import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeWrites } from './fakeWrites.testutil.js'

// A device lost mid-run: ensureDevice finds none when the next map asks.
const { ensureDevice, lossDetailSoon } = vi.hoisted(() => ({
  ensureDevice: vi.fn(async () => null),
  lossDetailSoon: vi.fn(async () => ''),
}))
// The maps that the CPU makes, with a flat one for each.
const cpuMaps = vi.hoisted(() => [])
vi.mock('../../core/sfm/reconstruction.js', async (original) => ({
  ...(await original()),
  computeDepthMap: async (_gray, width, height) => {
    cpuMaps.push(width)
    const n = width * height
    return { depth: new Float32Array(n), cost: new Float32Array(n), width, height }
  },
}))
vi.mock('./device.js', () => ({ ensureDevice, isGpuAvailable: () => true, lossDetail: () => '', lossDetailSoon }))

const { computeDepthMapGPU, keepSourcePlanes, watchRetries } = await import('./depthMapGpu.js')
const { depthMapOnBackend } = await import('../ops/depthBackend.js')
const { createDepthVram } = await import('../ops/depthVram.js')
const { DENSE_TUNING } = await import('../../core/tuning.js')
const { UPLOAD_DEVICE_BYTES } = await import('../../core/vramPlan.js')

describe('computeDepthMapGPU without a device', () => {
  it('throws, so the map falls back to the CPU instead of being skipped', async () => {
    const gray = new Uint8Array(16)
    const K = { fx: 4, fy: 4, cx: 2, cy: 2 }
    await expect(computeDepthMapGPU(gray, 4, 4, K, [{ gray, w: 4, h: 4, K }], {})).rejects.toThrow(/lost/)
  })
})

describe('computeDepthMapGPU called again before it is done', () => {
  it('takes one call at a time, and a call that failed does not hold the next', async () => {
    const gray = new Uint8Array(16)
    const K = { fx: 4, fy: 4, cx: 2, cy: 2 }
    const call = () => computeDepthMapGPU(gray, 4, 4, K, [{ gray, w: 4, h: 4, K }], {})
    let lose,
      lost = false
    const asked = new Promise((told) => {
      ensureDevice.mockImplementationOnce(() => {
        told()
        return new Promise((resolve) => (lose = () => resolve(null)))
      })
    })
    ensureDevice.mockImplementationOnce(async () => {
      expect(lost, 'the second call asks after the first has failed').toBe(true)
      return null
    })
    const first = call()
    const second = call()
    await asked
    lost = true
    lose()
    await expect(first).rejects.toThrow(/lost/)
    await expect(second).rejects.toThrow(/lost/)
  })
})

// A device that runs a whole call. Passes are under way until something waits for the
// queue; `staged` counts the bytes uploaded meanwhile (upload.js). Readbacks answer at
// once, or with `hold` when `answer()` says so. `slow` is the ms the clock moves in a wait for finished work, the browser's
// fixed wait: Firefox answers late. Of what a call computes only the marks of its bands and
// uploads are played. `shared`: the memory (fakeWrites.testutil.js). `drops(submit)` says which
// submits are answered and not done: { pass, n: how many came before of those with a pass, or
// without }. A new buffer has the bytes of a destroyed one of its size.
function fakeState({ slow = 0, shared = true } = {}) {
  const fake = {
    hold: false,
    busy: false,
    staged: 0,
    failing: null,
    calls: 0,
    widest: 0,
    held: 0,
    most: 0,
    drops: () => false,
  }
  const free = new Map() // size → the bytes of the destroyed buffers, the first one first
  const submits = { pass: 0, other: 0 }
  const submit = (compute, work) => {
    if (!fake.drops({ pass: compute, n: submits[compute ? 'pass' : 'other']++ })) for (const w of work) w()
  }
  const writes = fakeWrites({ shared, submit: (work) => submit(false, [work]) })
  const finish = () => {
    fake.busy = false
    writes.idle()
  }
  const pending = [] // the readbacks not answered
  // What the textures and buffers not destroyed take, and the most it was.
  const hold = (bytes) => {
    fake.held += bytes
    fake.most = Math.max(fake.most, fake.held)
    let live = true
    return () => {
      if (live) fake.held -= bytes
      live = false
    }
  }
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const upload = (bytes) => {
    if (fake.busy && bytes > 1000) fake.staged += bytes
  }
  // As a browser rejects a readback: an error whose message cannot be changed.
  const answerMap = ({ resolve, reject }) => {
    finish()
    if (fake.failing) reject(new DOMException(fake.failing, 'OperationError'))
    else resolve()
  }
  const device = {
    limits: {},
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createSampler: () => ({}),
    createBindGroup: () => (fake.calls++, {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createTexture: ({ size: [w, h, layers = 1] }) => {
      fake.widest = Math.max(fake.widest, w, h)
      return { createView: () => ({}), destroy: hold(w * h * layers) }
    },
    createBuffer: ({ size }) => ({
      get bytes() {
        return (this.held ??= free.get(size)?.shift() ?? new ArrayBuffer(size))
      },
      release: hold(size),
      destroy() {
        this.release()
        free.set(size, [...(free.get(size) ?? []), this.bytes])
      },
      unmap() {},
      getMappedRange() {
        return this.bytes
      },
      mapAsync: () =>
        new Promise((resolve, reject) => {
          if (!fake.hold) return queueMicrotask(() => answerMap({ resolve, reject }))
          pending.push({ resolve, reject })
        }),
    }),
    createCommandEncoder: () => {
      let compute = false
      const copies = []
      const uses = []
      return {
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups: () => (compute = true),
          end() {},
        }),
        copyBufferToBuffer: (from, at, to, there, n) => {
          uses.push(from, to)
          if (n > 2 ** 16) return // planes
          copies.push(() => new Uint8Array(to.bytes).set(new Uint8Array(from.bytes, at, n), there))
        },
        copyTextureToTexture() {},
        copyBufferToTexture: ({ buffer }) => uses.push(buffer),
        finish: () => ({ compute, copies, uses }),
      }
    },
    queue: {
      writeBuffer: (to, at, data, from = 0, size = data.byteLength - from) => {
        const bytes = new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + from, size)
        writes.write(to, () => new Uint8Array(to.bytes).set(bytes, at))
        upload(size)
      },
      submit: (buffers) => {
        const compute = buffers.some((b) => b.compute)
        if (compute) fake.busy = true
        if (fake.busy) writes.use(buffers.flatMap((b) => b.uses))
        submit(
          compute,
          buffers.flatMap((b) => b.copies),
        )
      },
      onSubmittedWorkDone: async () => {
        clock += slow
        finish()
      },
    },
  }
  fake.state = { device, lossInfo: null }
  fake.pending = () => pending.length
  fake.answer = () => pending.splice(0).forEach(answerMap)
  return fake
}

const gray = new Uint8Array(64 * 64)
const K = { fx: 60, fy: 60, cx: 32, cy: 32 }
const source = {
  gray,
  w: 64,
  h: 64,
  K,
  R: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t: [0.1, 0, 0],
}
// The fake's promises are all settled from the microtask queue, so once that is drained,
// which is when this runs, every call stands where it waits for the test.
const drained = () => new Promise((resolve) => setImmediate(resolve))

const call = (plan) =>
  computeDepthMapGPU(gray, 64, 64, K, [source], { depthMin: 1, depthMax: 2, iterations: 1, ...(plan && { plan }) })

describe('computeDepthMapGPU with a device that answers', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', {})
    vi.stubGlobal('GPUBufferUsage', {})
    vi.stubGlobal('GPUMapMode', {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    ensureDevice.mockReset()
    keepSourcePlanes(0)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // Two calls on a device that is lost under them; `after` is what the run then gets.
  const loseTwo = async (after, plan) => {
    const old = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? after() : old.state))
    old.hold = true
    const both = Promise.allSettled([call(plan), call(plan)])
    await drained()
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    return { old, both: await both }
  }

  it('makes no call again after a lost device, and says so of both', async () => {
    const told = vi.fn()
    watchRetries(told)
    const next = fakeState()
    const { both } = await loseTwo(() => next.state)
    expect(both.map((r) => [r.reason.message, r.reason.deviceLost])).toEqual([
      ['gone', true],
      ['gone', true],
    ])
    expect(told).not.toHaveBeenCalled()
    watchRetries(null)
    expect(next.calls).toBe(0)
    // The device is not given up: the next map's call runs.
    expect((await call()).depth).toHaveLength(64 * 64)
  })

  it('takes a plan’s calls only on the device that took its first', async () => {
    const plan = { state: null, alone: false }
    const next = fakeState()
    const { old } = await loseTwo(() => next.state, plan)
    // A later call of a map under way at the loss: that loss, whichever device is there now.
    for (const there of [next.state, null]) {
      ensureDevice.mockResolvedValue(there)
      await expect(call(plan)).rejects.toMatchObject({ deviceLost: true, loss: old.state.lossInfo })
    }
    ensureDevice.mockResolvedValue(next.state)
    expect((await call({ state: null, alone: true })).depth).toHaveLength(64 * 64)
    expect(next.calls).toBe(1)
  })

  // A run of the depth op over maps of 1500 × 1000, planned within `vramBytes`: the backend and
  // the plan as workers/ops/dense.js makes them, and map `k` on them. `sources`: the poses.
  const width = 1500,
    height = 1000
  function depthRun({ vramBytes, sources, depths = [4, 5], geom = false }) {
    const photo = { gray: new Uint8Array(width * height), K: { fx: 1500, fy: 1500, cx: 750, cy: 500 } }
    const bk = { backend: computeDepthMapGPU, limits: {}, gpuFallbacks: 0, probe: null, gpuMaps: 1 }
    const events = []
    const emit = (ev, [a]) => events.push([ev, a])
    const { depthTileOverlap: tileOverlap } = DENSE_TUNING
    const map = { sizes: [{ width, height }], tileOverlap, sources: sources.length, geom }
    const vram = createDepthVram({ bk, gpu: { vramBytes }, map, tilePx: 0, emit })
    vram.fit()
    const cam = (t) => ({ R: source.R, t })
    const plane = (value, n = 1) => new Float32Array(width * height * n).fill(value)
    const z = (i) => depths[0] + ((depths[1] - depths[0]) * (i % 5)) / 4
    const mapOf = (k) =>
      depthMapOnBackend(bk, {
        k,
        total: 3,
        img: { name: `${k}` },
        ref: { ...photo, width, height, cam: cam([0, 0, 0]) },
        sources: sources.map((t) => ({ gray: photo.gray, w: width, h: height, K: photo.K, cam: cam(t), mask: null })),
        sparsePos: Float64Array.from({ length: 90 }, (_, i) => (i % 3 === 2 ? z((i - 2) / 3) : ((i * 7) % 11) / 11)),
        srcUuids: sources.map((_, i) => `${i}`),
        settingsFor: () => ({
          iterations: 1,
          coarseLong: 1500,
          tilePx: vram.tilePx,
          gpuPlan: vram.plan,
          maxCallBytes: vram.maxCallBytes,
        }),
        logHooks: {},
        geomInputs: geom
          ? async () => ({
              ph: { depth: plane(depths[0]), cost: plane(0.1), normals: plane(0, 3), width, height },
              srcDepth: sources.map(() => plane(depths[0])),
            })
          : null,
        lost: vram.lost,
        canProbe: false,
        settings: {},
        emit: () => {},
      })
    return { bk, vram, mapOf, told: (name) => events.filter(([ev]) => ev === name).map(([, e]) => e), tileOverlap }
  }

  it('computes both maps under way at a loss again in the smaller tiles of the new plan', async () => {
    const old = fakeState(),
      next = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? next.state : old.state))
    old.hold = true
    const { bk, mapOf, told, tileOverlap } = depthRun({ vramBytes: 100 * 2 ** 20, sources: [[0.1, 0, 0]] })
    const both = Promise.all([mapOf(1), mapOf(2)])
    await drained()
    expect([old.pending(), old.widest]).toEqual([4, width])
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    for (const { dm } of await both) expect(dm.depth).toHaveLength(width * height)
    expect(told('depthTiles').map((e) => e.tilePx)).toEqual([768])
    expect(next.widest).toBeGreaterThan(0)
    expect(next.widest).toBeLessThanOrEqual(768 + 2 * tileOverlap)
    expect(told('gpuLoss')).toHaveLength(1)
    expect([bk.backend, bk.gpuFallbacks]).toEqual([computeDepthMapGPU, 0])
  })

  it('computes the map on the CPU at once at a second loss soon after, and the maps after it too', async () => {
    const devices = [fakeState(), fakeState(), fakeState()]
    let lost = 0
    ensureDevice.mockImplementation(async () => devices[lost].state)
    for (const fake of devices.slice(0, 2)) {
      fake.hold = true
      // As the browser does: the readback fails, and the next request gets another device.
      fake.lose = () => {
        fake.failing = 'gone'
        fake.state.lossInfo = { reason: 'unknown' }
        lost++
        fake.answer()
      }
    }
    const { bk, mapOf } = depthRun({ vramBytes: 1000 * 2 ** 20, sources: [[0.1, 0, 0]] })
    cpuMaps.length = 0
    const first = mapOf(1)
    for (const fake of devices.slice(0, 2)) {
      await drained()
      expect(fake.pending()).toBe(2)
      fake.lose()
    }
    await first
    expect([cpuMaps.length, bk.backend]).toEqual([1, undefined])
    await mapOf(2)
    expect([cpuMaps.length, devices[2].calls]).toEqual([2, 0])
  })

  // Half of the sources look from the side and half from below, from near ground to far: a tile's crops
  // reach far past the tile, one along each axis, and the layers are as large as both.
  it.each([
    ['first', false, 35],
    ['geometric', true, 64],
  ])('holds no more than planned in tiles whose sources see far past them: the %s pass', async (_, geom, mib) => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    const sources = [1.5, 1.4, 1.3, 1.2].flatMap((far) => [
      [far, 0, 0],
      [0, far, 0],
    ])
    const { vram, mapOf } = depthRun({ vramBytes: mib * 2 ** 20, sources, depths: [8, 24], geom })
    expect(vram.tilePx).toBe(512)
    expect((await mapOf(1)).dm.depth).toHaveLength(width * height)
    expect(fake.held).toBe(UPLOAD_DEVICE_BYTES) // the device's
    expect(vram.bytes).toBeLessThanOrEqual(mib * 2 ** 20)
    expect(fake.most).toBeLessThanOrEqual(vram.bytes + 2 ** 12) // the few hundred bytes of the parameters
    // The estimate is of use: not far from what was held.
    expect(fake.most).toBeGreaterThan(vram.bytes / 3)
  })

  it('gives the kept planes up and makes a call again whose readback fails', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    keepSourcePlanes(1e6)
    fake.hold = true
    const one = call()
    await drained()
    fake.failing = 'out of memory'
    fake.answer()
    fake.failing = null
    fake.hold = false
    expect((await one).depth).toHaveLength(64 * 64)
    expect(fake.calls).toBe(2)
  })

  it('says that the device was lost in the error of a failed readback', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    lossDetailSoon.mockResolvedValueOnce('; device lost (unknown)')
    fake.state.lossInfo = { reason: 'unknown' }
    fake.failing = 'unmapped'
    const error = await call().catch((e) => e)
    expect(error.message).toBe('unmapped; device lost (unknown)')
    expect(error.deviceLost).toBe(true)
  })

  // Each submit of a map in turn is left out, after `maps` whole ones: first those of its bands,
  // then those that bring what it reads. The buffers of the map before are used again. A call made
  // by itself, with no plane kept, is made once more all the same.
  it.each(
    [
      ['the first map', 0],
      ['a map after another one', 1],
    ].flatMap((row) => [true, false].flatMap((pass) => [true, false].map((shared) => [...row, pass, shared]))),
  )('gives no map of which the driver left out a submit: %s, %i, pass %s, shared %s', async (_, maps, pass, shared) => {
    const run = async (lost) => {
      const fake = fakeState({ shared })
      ensureDevice.mockResolvedValue(fake.state)
      for (let k = 0; k < maps; k++) await call()
      const told = vi.fn()
      watchRetries(told)
      let of = 0
      fake.drops = (submit) => submit.pass === pass && of++ === lost
      expect((await call()).depth).toHaveLength(64 * 64)
      watchRetries(null)
      return { of, told: told.mock.calls.map(([e]) => e.message), calls: fake.calls - maps }
    }
    const { of, told } = await run(-1)
    expect(of).toBeGreaterThan(3)
    expect(told).toEqual([])
    for (let lost = 0; lost < of; lost++)
      expect(await run(lost)).toMatchObject({
        told: [expect.stringMatching(/left out a part of a depth map/)],
        calls: 2,
      })
  })

  // As a run makes them: in tiles, and one map at a time after a lost device.
  it.each([
    ['whole', 1000, false],
    ['in tiles', 35, false],
    ['by itself', 1000, true],
  ])('makes a map whose work was left out again on the GPU, then on the CPU: %s', async (_, mib, alone) => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    const { bk, vram, mapOf } = depthRun({ vramBytes: mib * 2 ** 20, sources: [[0.1, 0, 0]] })
    vram.plan.alone = alone
    expect(vram.tilePx > 0).toBe(mib < 1000)
    cpuMaps.length = 0
    fake.drops = ({ pass, n }) => pass && n === 0
    expect((await mapOf(1)).gpu).toBe(true)
    expect([cpuMaps.length, bk.gpuFallbacks]).toEqual([0, 0])
    fake.drops = ({ pass }) => pass
    const calls = fake.calls
    expect((await mapOf(2)).gpu).toBe(false)
    expect([cpuMaps.length > 0, bk.gpuFallbacks, fake.calls - calls]).toEqual([true, 1, 2])
  })

  it.each([
    ['shared', true],
    ['its own', false],
  ])('makes a map again that read a kept plane which never arrived, or a copy of it: memory %s', async (_, shared) => {
    let of = 1
    for (let lost = 0; lost < of; lost++) {
      const fake = fakeState({ shared })
      ensureDevice.mockResolvedValue(fake.state)
      keepSourcePlanes(1e6)
      const told = vi.fn()
      watchRetries(told)
      let first = 0 // the submits without a pass until the call is made again
      fake.drops = ({ pass, n }) => !pass && (told.mock.calls.length || first++, n === lost)
      expect((await call()).depth).toHaveLength(64 * 64)
      watchRetries(null)
      expect(told.mock.calls.map(([e]) => e.message)).toEqual([expect.stringMatching(/left out a part/)])
      expect(fake.calls).toBe(2)
      of = first
    }
    expect(of).toBeGreaterThan(3)
  })

  it('fails a call that was alone and had no planes kept', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    fake.failing = 'bad'
    await expect(call()).rejects.toThrow('bad')
    expect(fake.calls).toBe(1)
  })

  // The next call's uploads may queue behind the passes of the one before only where the
  // browser reports finished work at once.
  it('runs the next call up to its readback behind the one before, finished work told at once', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    fake.hold = true
    const all = Promise.all([call(), call(), call()])
    await drained()
    expect(fake.pending()).toBe(6) // all three read back at once: two buffers each
    expect(fake.staged).toBeGreaterThan(0)
    fake.answer()
    await all
  })

  it('keeps the device to the end of a call, finished work told late', async () => {
    const fake = fakeState({ slow: 100 })
    ensureDevice.mockResolvedValue(fake.state)
    fake.hold = true
    const all = Promise.all([call(), call(), call()])
    for (let done = 0; done < 3; done++) {
      await drained()
      expect(fake.pending()).toBe(2) // one call at a time
      fake.answer()
    }
    await all
    expect(fake.staged).toBe(0)
  })
})
