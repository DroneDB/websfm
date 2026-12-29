// A texture run as the app makes it, in one Node process: the store's run over a pool of
// workers that are the real ops (workers/ops/texture.js), each with its own state, and
// messages that are copied.

import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMeshTexture } from './meshTexture.js'
import { _resetFlagsForTests, setTuningOverride } from '../tuningOverrides.js'
import { noteGpuLoss } from '../gpuStep.js'
import { madeText } from '../../core/leftGpu.js'
import { shownToasts as toasts } from '../../composables/toasts.testutil.js'
import { photoDecoder, posted } from './orthoRun.testutil.js'
import { photoUrl } from '../../utils/photoSource.js'
import { projectVertices, rasterizeDepth } from '../../core/products/texture/visibility.js'

const at = vi.hoisted(() => ({
  workers: 1,
  call: null,
  plan: null,
  least: null,
  gpu: null,
  kept: new Map(),
  lost: false,
}))
vi.mock('../../workers/computeClient.js', () => {
  const op = (name) => (input, hooks) => at.call(name, input, hooks)
  return {
    get POOL_SIZE() {
      return at.workers
    },
    ...Object.fromEntries(
      ['Begin', 'Measure', 'Visibility', 'Layout', 'Bake', 'BakeAdd', 'Finish', 'Abort'].map((s) => [
        `texture${s}`,
        op(`texture${s}`),
      ]),
    ),
    isAbort: () => false,
    runSignal: () => undefined,
    endIdleWorkers: () => 0,
    throwIfCancelled: () => {},
    setGpuCaps: () => {},
    gpuDescribe: async () => ({
      vendor: 'v',
      architecture: 'a',
      engine: '',
      bufferBytes: 2 ** 30,
      bindingBytes: 2 ** 30,
    }),
    gpuProbeVram: async () => ({ usableVramBytes: 2 ** 32, uploadBps: 1, readbackBps: 1 }),
  }
})
// What the browser says of the last device it lost (`at.lost`).
vi.mock('../../workers/gpu/device.js', async (original) => ({
  ...(await original()),
  lossDetailSoon: async () => (at.lost ? '; device lost (unknown)' : ''),
}))
// The plan of `at.plan`, or (null) the real one, which measures and keeps what it finds; with
// `at.least` as the rate from which the CPU's matters.
vi.mock('../stepDecision.js', async (original) => {
  const real = await original()
  const planStep = async (step, work, options) => {
    if (at.plan) return at.plan
    const measure = (given) => options.measure({ ...given, ...(at.least && { leastCpu: () => at.least }) })
    return real.planStep(step, work, { ...options, measure })
  }
  return { ...real, planStep }
})
vi.mock('../../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
}))
vi.mock('../../workers/gpu/deviceAdapter.js', async (original) => ({
  ...(await original()),
  requestGpuAdapter: async () => ({ info: { vendor: 'v', architecture: 'a' } }),
}))
vi.mock('../../workers/gpu/textureDepthGpu.js', async (original) => ({
  ...(await original()),
  createTextureDepthGpu: async (...args) => at.gpu(...args),
}))
const { makeTextureOps } = await import('../../workers/ops/texture.js')

// ── The scene ──────────────────────────────────────────────────────────────────

const N = 16, // quads to a side
  VIEWS = 16,
  FAR_VIEW = 4, // sees a corner of the mesh, too little to check the GPU on
  PHOTO = [160, 120]

const bumpyMesh = () => gridMesh(N)
function gridMesh(N) {
  const pos = [],
    idx = []
  for (let r = 0; r <= N; r++)
    for (let c = 0; c <= N; c++) pos.push(c / 4 - 2, r / 4 - 2, 0.4 * Math.sin(1.7 * c) * Math.cos(1.3 * r))
  for (let r = 0; r < N; r++)
    for (let c = 0; c < N; c++) {
      const a = r * (N + 1) + c
      idx.push(a, a + 1, a + N + 2, a, a + N + 2, a + N + 1)
    }
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) }
}

// The photos are taken from eight places, two from each: a face scores the same in both,
// and each photo shows other pixels.
const centreOf = (k) => {
  const place = k % (VIEWS / 2)
  return k === FAR_VIEW ? [-4.2, -3.5, 5] : [(place % 4) - 1.5, place < 4 ? -0.7 : 0.8, 5]
}
const cameraOf = (k) => {
  const [x, y, z] = centreOf(k)
  const R = [
    [1, 0, 0],
    [0, -1, 0],
    [0, 0, -1],
  ]
  return { R, t: [-x, y, z], K: { fx: 150, fy: 150, cx: 79.5, cy: 59.5 } }
}

// A GPU pass as a sound driver gives it: about one pixel in a hundred is not the CPU's.
// `broken`: a view that it draws wrong all over, and the other from that place, or (true) all. `loses`: the
// number of renders after which the device is lost. `slow`: render number → its extra ms.
// A device draws one view at a time; `gone(drawing)` hears when it is destroyed.
const gpuPass =
  ({ broken = null, loses = Infinity, slow = () => 0, renders = 0, drawing = false, gone }) =>
  (P, idx) => ({
    async render(cam, grid) {
      if (drawing) throw new Error('two views at once')
      drawing = true
      if (loses-- <= 0) throw new Error('device lost')
      const ms = slow(++renders)
      if (ms) await new Promise((done) => setTimeout(done, ms))
      drawing = false
      const depth = rasterizeDepth(projectVertices(P, cam, grid), idx, grid.width, grid.height)
      const wrong = broken === true || (broken != null && [0, 1].every((i) => cam.t[i] === cameraOf(broken).t[i]))
      return depth.map((z, i) => (wrong || Math.imul(i + 1, 0x9e3779b1) >>> 0 < 0.01 * 2 ** 32 ? 0.8 * z : z))
    },
    destroy: () => gone(drawing),
  })

/** The texture of the scene with `workers` in the pool. `plan`: null for the real one;
 *  `fails(name, input)`: an op that is cancelled; `missing`: the device that is not to be had; `room`: the
 *  workers that the budget is said to have room for. → { digest, lines,
 *  asked: the ops in the order they were asked for, devices: how many GPU passes were made,
 *  gone: each one's end, whether it was drawing then } */
async function texture(
  workers,
  {
    backend = 'webgpu',
    plan,
    fails = () => false,
    missing = 0,
    room = null,
    lose = 0,
    loseAt = 0,
    rates = null,
    ...gpu
  } = {},
) {
  const asked = []
  let devices = 0
  const gone = []
  // The decoder gets the stored file of a photo, not its URL.
  const rasterize = photoDecoder([], async () => {})
  const pool = Array.from({ length: workers }, () => makeTextureOps({ rasterize }))
  at.workers = workers
  at.plan = plan === null ? null : { backend, workers, batch: 1, rates }
  at.lost = lose > 0 || loseAt > 0
  at.gpu = (P, idx, { onNull }) => {
    if (++devices !== missing) {
      let done
      gone.push(new Promise((resolve) => (done = resolve)))
      // The first `lose` devices are lost under their first pass, and the one `loseAt`.
      return gpuPass({ ...gpu, ...((devices <= lose || devices === loseAt) && { loses: 0 }), gone: done })(P, idx)
    }
    onNull('no device')
    return null
  }
  at.call = async (name, input, { worker = 0, onLog, onProgress, onEvent } = {}) => {
    asked.push([name, input.phase, input.side].filter(Boolean).join(' '))
    if (fails(name, input)) throw new Error('cancelled')
    const emit = (ev, args) =>
      ev === 'log' ? onLog?.(...args) : ev === 'progress' ? onProgress?.(...args) : onEvent?.(ev, args)
    const { result } = await pool[worker][name]([posted(input)], { emit })
    return posted(name === 'textureBegin' ? { ...result, ...room } : result)
  }
  const images = Array.from({ length: VIEWS }, (_, k) => ({
    uuid: `photo-${k}`,
    name: `photo-${k}.jpg`,
    url: photoUrl(new File([], `photo:${k}:${PHOTO.join(':')}`)),
    meta: { width: PHOTO[0], height: PHOTO[1] },
  }))
  const lines = [],
    fallbacks = []
  toasts.value = []
  const { textureGeometry } = createMeshTexture({
    frameModelFor: { value: () => ({}) },
    images: { value: images },
    imagesStore: { whenComputeReady: async () => {} },
    log: (text, _level, _source, opts) => {
      lines.push(text)
      if (opts?.fallback) fallbacks.push(text)
    },
    mainSparseCloud: { value: { cameras: new Map(images.map((im, k) => [im.uuid, cameraOf(k)])), points: [] } },
  })
  const made = await textureGeometry(bumpyMesh(), { pageSize: 512, maxPages: 2, useGpu: true })
  const hash = createHash('sha256')
  for (const a of [made.mesh.pos, made.mesh.idx, made.mesh.uv, made.texture.data]) hash.update(a)
  const told = toasts.value.map(({ detail: { key, params } }) => [key, params.cause.key, params.time.key])
  const again = toasts.value.map(({ detail: { params } }) => params.again)
  return { digest: hash.digest('hex'), lines, fallbacks, told, again, asked, devices, gone, made: made.summary.made }
}

beforeAll(() => {
  setActivePinia(createPinia())
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(data) {
        this.data = data
      }
    },
  )
  // A page "encoded" as its own pixels.
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = () => ({ putImageData: ({ data }) => (this.data = data.slice()) })
      convertToBlob = async () => new Blob([this.data])
    },
  )
})
afterAll(() => vi.unstubAllGlobals())

describe('a mesh texture over the pool', () => {
  it.each([
    ['all its z-buffers from the GPU', {}],
    // (the digest of the cut into eight parts, on which the check of the GPU depends too)
    ['views that the GPU draws wrong', { broken: 2 }, 'd03a0699'],
    ['all of them from the CPU', { backend: 'wasm' }],
  ])('is the same with any number of workers: %s', async (_, how, digest) => {
    const one = await texture(1, how)
    if (digest) expect(one.digest.slice(0, 8)).toBe(digest)
    for (const workers of [2, 3, 8]) expect((await texture(workers, how)).digest, `${workers} workers`).toBe(one.digest)
  })

  it.each([
    ['fails in all of them', { loses: 1 }],
    ['is missing in one of them', { missing: 2 }],
  ])('leaves the GPU with the whole run where it %s', async (_, how) => {
    const cpu = await texture(1, { backend: 'wasm' })
    for (const workers of [2, 8]) {
      const { digest, devices } = await texture(workers, how)
      expect(digest, `${workers} workers`).toBe(cpu.digest)
      expect(devices).toBe(workers)
    }
  })

  it.each([
    ['takes all its z-buffers again from a new device after a first lost one', 1, {}],
    ['takes them from the CPU after a second lost device', 2, { backend: 'wasm' }],
  ])('%s', async (_, lose, same) => {
    noteGpuLoss(null)
    const { digest, devices } = await texture(1, { lose })
    expect(digest).toBe((await texture(1, same)).digest)
    expect(devices).toBe(2)
  })

  it.each([
    ['that is lost twice', { lose: 4 }, 'device-lost'], // (by each of two workers)
    ['that gives an error', { loses: 1 }, 'gpu-failed'],
  ])('says that it starts again on the CPU after a GPU %s, and for how long', async (_, how, cause) => {
    noteGpuLoss(null)
    const known = await texture(1, { ...how, rates: { gpu: 100, cpu: 2 } })
    const notice = (time) => ['leftGpu.texture.message', `leftGpu.cause.${cause}`, `runTime.${time}`]
    expect(known.told).toEqual([notice('about')])
    expect(known.made).toEqual({ gpu: 0, cpu: VIEWS })
    noteGpuLoss(null)
    expect((await texture(1, { ...how, rates: { gpu: 100, cpu: null, atMost: { cpu: 2 } } })).told).toEqual([
      notice('atLeast'),
    ])
    // No speed known: after the first photo on each worker.
    noteGpuLoss(null)
    const measured = await texture(2, how)
    expect(measured.told).toEqual([notice('unknown'), notice('about')])
    // Each failure and each notice is a line that a problem report lists.
    expect(measured.fallbacks.length).toBeGreaterThan(measured.told.length)
    expect(measured.lines.some((l) => /depth pass on the CPU: 0 photos on the GPU, 16 on the CPU/.test(l))).toBe(true)
  })

  it('says nothing of the processor after a first lost device, nor where nothing fails', async () => {
    noteGpuLoss(null)
    const once = await texture(1, { lose: 1 })
    // (the far view covers too little to check the GPU by, and is the CPU's)
    expect([once.told, once.made, once.fallbacks.length]).toEqual([[], { gpu: VIEWS - 1, cpu: 1 }, 1])
    const whole = await texture(1)
    expect([whole.told, whole.fallbacks]).toEqual([[], []])
  })

  it.each([1, 2, 8])(
    'says that it moved to the CPU when the check fails in every part: %i workers',
    async (workers) => {
      const known = await texture(workers, { broken: true, rates: { gpu: 100, cpu: 2 } })
      expect(known.told).toEqual([['leftGpu.texture.message', 'leftGpu.cause.gpu-check', 'runTime.about']])
      expect(known.again).toEqual(['no'])
      expect([known.made, known.fallbacks.length]).toEqual([{ gpu: 0, cpu: VIEWS }, 1])
      // With one part to a worker the run is over before the others could give a speed.
      if (workers === 8) return
      expect((await texture(workers, { broken: true })).told.map(([, , time]) => time)).toEqual([
        'runTime.unknown',
        'runTime.about',
      ])
    },
  )

  it.each([
    ['on the CPU, as the GPU fails', { missing: 6 }, ['gpu-failed', 'yes']],
    ['on a new device, whose checks fail too', { loseAt: 6 }, ['gpu-check', 'no']],
  ])('says it again where all parts start again after failed checks: %s', async (_, how, then) => {
    noteGpuLoss(null)
    const { told, again } = await texture(1, { broken: true, rates: { gpu: 100, cpu: 2 }, ...how })
    expect(told.map(([, cause], i) => [cause.split('.').at(-1), again[i]])).toEqual([['gpu-check', 'no'], then])
  })

  it.each([0, 2])('only logs a part whose check fails (view %i), which its worker makes on the CPU', async (broken) => {
    for (const workers of [1, 2, 8]) {
      const { told, made, fallbacks, lines } = await texture(workers, { broken })
      expect([told, made.gpu > made.cpu, made.gpu + made.cpu, fallbacks.length]).toEqual([[], true, VIEWS, 1])
      // The log says how many each made.
      expect(lines.filter((line) => line.includes(madeText(made, 'photos')))).toHaveLength(1)
    }
  })

  it('plans the parts of the visibility and the pages of the bake each beside its own workers', async () => {
    const plan = async (pages, memBudgetBytes) => {
      const views = Array.from({ length: 24 }, (_, k) => ({ ...cameraOf(k), width: 160, height: 120 }))
      const settings = { shares: 8, parts: 8, pageSize: 1024, maxPages: pages, bufferSide: 160, memBudgetBytes }
      let reserved = 0
      const emit = (ev, [given]) => ev === 'reserve' && (reserved = given.bytes)
      const { result } = await makeTextureOps().textureBegin([{ runId: 'r', mesh: gridMesh(120), views, settings }], {
        emit,
      })
      return { ...result, reserved }
    }
    const MB = 2 ** 20
    const F = 2 * 120 * 120
    // (each of 24 views may put every face in a list: 6 bytes, and 10 for the lists of a part)
    const partsBytes = F * (24 * 6 + 8 * 10)
    const all = await plan(1, 1024 * MB)
    expect([all.shares, all.bakeShares]).toEqual([8, 8])
    expect(all.reserved).toBe(partsBytes + 8 * all.perShare)
    // Room for four workers beside the parts, and for more beside one page.
    const few = await plan(1, partsBytes + 4.5 * all.perShare)
    expect(few.shares).toBe(4)
    expect(few.bakeShares).toBe(Math.min(8, Math.floor((partsBytes + 4.5 * all.perShare - 4 * MB) / all.perShare)))
    // Many pages: they leave the visibility its workers.
    const paged = await plan(15, 64 * MB + 2.5 * all.perShare)
    expect(paged.bakeShares).toBe(2)
    expect(paged.shares).toBeGreaterThan(2)
    for (const p of [few, paged]) expect(p.reserved).toBeGreaterThan(0)
    expect(few.reserved).toBeLessThanOrEqual(partsBytes + 4.5 * all.perShare)
    expect(paged.reserved).toBeLessThanOrEqual(64 * MB + 2.5 * all.perShare)
  })

  it.each([
    ['8 in place of the default 16 with a budget of 4 GB or less', 16, 4, 8],
    ['the default with more', 16, 6, 16],
    ['a cap the user set, whatever the budget', 12, 4, 12],
  ])('takes at most %s atlas pages', async (_name, asked, gib, pages) => {
    const views = Array.from({ length: 4 }, (_, k) => ({ ...cameraOf(k), width: 160, height: 120 }))
    const settings = { pageSize: 1024, maxPages: asked, memBudgetBytes: gib * 2 ** 30 }
    const { result } = await makeTextureOps().textureBegin([{ runId: 'r', mesh: gridMesh(20), views, settings }], {
      emit: () => {},
    })
    expect(result.maxPages).toBe(pages)
  })

  it('gives the bake the workers that the pages leave room for, however few saw the faces', async () => {
    const { asked, digest } = await texture(8, { room: { shares: 2, bakeShares: 6 } })
    const count = (op) => asked.filter((a) => a === op).length
    expect([count('textureVisibility'), count('textureBake')]).toEqual([2, 5])
    expect(digest).toBe((await texture(8)).digest)
  })

  describe('with no speed of this computer kept', () => {
    const KEY = 'websfm.compute.machineProfile'
    const keptRates = () => JSON.parse(at.kept.get(KEY) ?? 'null')?.rates.texture ?? null
    beforeEach(() => {
      at.kept.clear()
      _resetFlagsForTests()
      setTuningOverride('compute', ['measureCostS'], 0) // (else so few views are not measured)
    })

    it('does not time a run too small to win the time back: all on the GPU', async () => {
      setTuningOverride('compute', ['measureCostS'], 1)
      const { digest, asked } = await texture(2, { plan: null })
      expect(asked.some((op) => op.startsWith('textureMeasure'))).toBe(false)
      expect(digest).toBe((await texture(2)).digest)
      expect(keptRates()).toBe(null)
    })

    it('times each processor on all workers at once, keeps the rates, and follows them', async () => {
      const { digest, asked } = await texture(3, { plan: null })
      const phases = ['load', 'start gpu', 'run gpu', 'start cpu', 'run cpu']
      const timed = asked.filter((op) => op.startsWith('textureMeasure'))
      for (const p of phases) expect(timed.filter((op) => op.endsWith(p)).length % 3, p).toBe(0)
      expect([...new Set(timed)]).toEqual(phases.map((p) => `textureMeasure ${p}`))
      const { gpu, cpu, workers, unitCost } = keptRates()
      expect(workers).toBe(3)
      expect(unitCost.cpu).toBe(2 * N * N)
      expect(digest).toBe((await texture(3, { backend: cpu > 1.7 * gpu ? 'wasm' : 'webgpu' })).digest)
    })

    it('makes no more of the CPU than its first views where these show that its rate cannot matter', async () => {
      at.least = 1e9
      const { asked } = await texture(3, { plan: null }).finally(() => (at.least = null))
      expect(asked).toContain('textureMeasure start cpu')
      expect(asked).not.toContain('textureMeasure run cpu')
    })

    // (other numbers of workers than above: what a session found holds for its own)
    it('goes to the CPU with a GPU over the time limit, and keeps no rate of it', async () => {
      setTuningOverride('compute', ['measureLimitS'], 0.2)
      const { digest, lines, gone } = await texture(2, { plan: null, slow: () => 400 })
      expect(digest).toBe((await texture(2, { backend: 'wasm' })).digest)
      expect(lines.some((l) => /GPU none in the time limit/.test(l))).toBe(true)
      // Each device ends, and not under the pass that went on after the limit.
      expect(await Promise.all(gone)).toEqual([false, false])
      expect(keptRates()).toBe(null)
    })

    it('takes the time of the start where the timed run passes the limit, and goes on after that pass', async () => {
      setTuningOverride('compute', ['measureLimitS'], 1)
      setTuningOverride('compute', ['switchMargin'], 1e6) // (so it stays on the GPU)
      const { digest, gone } = await texture(4, {
        plan: null,
        slow: (n) => (n === 1 ? 100 : n === 2 ? 1500 : 0),
      })
      const { gpu, atMost } = keptRates()
      expect(atMost).toBeUndefined()
      expect(gpu).toBeGreaterThan(4 / 1)
      expect(gpu).toBeLessThan(4 / 0.1)
      expect(digest).toBe((await texture(4)).digest)
      expect(await Promise.all(gone)).toEqual(Array(4).fill(false))
    })

    it('goes to the CPU with a GPU that fails when it is timed, and says why', async () => {
      const { digest, lines, asked } = await texture(5, { plan: null, missing: 3 })
      expect(digest).toBe((await texture(5, { backend: 'wasm' })).digest)
      // (the mesh went to each worker once)
      expect(asked.filter((op) => op === 'textureMeasure load')).toHaveLength(5)
      expect(lines.some((l) => /could not be timed \(no device\)/.test(l))).toBe(true)
      expect(asked.some((op) => /cpu/.test(op))).toBe(false)
    })

    it('keeps nothing of a measurement that is cancelled', async () => {
      const fails = (_, { phase, side }) => phase === 'run' && side === 'cpu'
      await expect(texture(6, { plan: null, fails })).rejects.toThrow('cancelled')
      expect(keptRates()).toBe(null)
    })
  })
})
