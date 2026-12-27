// A texture run as the app makes it, in one Node process: the store's run over a pool of
// workers that are the real ops (workers/ops/texture.js), each with its own state, and
// messages that are copied.

import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMeshTexture } from './meshTexture.js'
import { photoDecoder, posted } from './orthoRun.testutil.js'
import { projectVertices, rasterizeDepth } from '../../core/products/texture/visibility.js'

const at = vi.hoisted(() => ({ workers: 1, call: null, plan: null, gpu: null, kept: new Map() }))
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
    throwIfCancelled: () => {},
  }
})
// The plan of `at.plan`, or (null) the real one, which measures and keeps what it finds.
vi.mock('../stepDecision.js', async (original) => {
  const real = await original()
  return { ...real, planStep: async (...args) => at.plan ?? real.planStep(...args) }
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
  createTextureDepthGpu: async (P, idx) => at.gpu(P, idx),
}))
const { makeTextureOps } = await import('../../workers/ops/texture.js')

// ── The scene ──────────────────────────────────────────────────────────────────

const N = 16, // quads to a side
  VIEWS = 16,
  FAR_VIEW = 4, // sees a corner of the mesh, too little to check the GPU on
  PHOTO = [160, 120]

function bumpyMesh() {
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
// `broken`: a view that it draws wrong all over, and the other from that place. `loses`: the
// number of renders after which the device is lost.
const gpuPass =
  ({ broken = null, loses = Infinity }) =>
  (P, idx) => ({
    async render(cam, grid) {
      if (loses-- <= 0) throw new Error('device lost')
      const depth = rasterizeDepth(projectVertices(P, cam, grid), idx, grid.width, grid.height)
      const wrong = broken != null && [0, 1].every((i) => cam.t[i] === cameraOf(broken).t[i])
      return depth.map((z, i) => (wrong || Math.imul(i + 1, 0x9e3779b1) >>> 0 < 0.01 * 2 ** 32 ? 0.8 * z : z))
    },
    destroy() {},
  })

/** The texture of the scene with `workers` in the pool. `plan`: null for the real one;
 *  `fails(name, input)`: an op that is cancelled. → { digest, lines,
 *  asked: the ops in the order they were asked for, devices: how many GPU passes were made } */
async function texture(workers, { backend = 'webgpu', gpuShare = null, plan, fails = () => false, ...gpu } = {}) {
  const asked = []
  let devices = 0
  const pool = Array.from({ length: workers }, () => makeTextureOps({ rasterize: photoDecoder([], async () => {}) }))
  at.workers = workers
  at.plan = plan === null ? null : { backend, gpuShare, workers, batch: 1 }
  at.gpu = (...args) => {
    devices++
    return gpuPass(gpu)(...args)
  }
  at.call = async (name, input, { worker = 0, onLog, onProgress } = {}) => {
    asked.push([name, input.phase, input.side].filter(Boolean).join(' '))
    if (fails(name, input)) throw new Error('cancelled')
    const emit = (ev, args) => ({ log: onLog, progress: onProgress })[ev]?.(...args)
    return posted((await pool[worker][name]([posted(input)], { emit })).result)
  }
  const images = Array.from({ length: VIEWS }, (_, k) => ({
    uuid: `photo-${k}`,
    name: `photo-${k}.jpg`,
    url: `photo:${k}:${PHOTO.join(':')}`,
    meta: { width: PHOTO[0], height: PHOTO[1] },
  }))
  const lines = []
  const { textureGeometry } = createMeshTexture({
    frameModelFor: { value: () => ({}) },
    images: { value: images },
    imagesStore: { whenComputeReady: async () => {} },
    log: (text) => lines.push(text),
    mainSparseCloud: { value: { cameras: new Map(images.map((im, k) => [im.uuid, cameraOf(k)])), points: [] } },
  })
  const made = await textureGeometry(bumpyMesh(), { pageSize: 512, maxPages: 2, useGpu: true })
  const hash = createHash('sha256')
  for (const a of [made.mesh.pos, made.mesh.idx, made.mesh.uv, made.texture.data]) hash.update(a)
  return { digest: hash.digest('hex'), lines, asked, devices }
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
    ['a fixed share of the views on the GPU', { gpuShare: 0.5 }],
    ['all of them from the CPU', { backend: 'wasm' }],
  ])('is the same with any number of workers: %s', async (_, how, digest) => {
    const one = await texture(1, how)
    if (digest) expect(one.digest.slice(0, 8)).toBe(digest)
    for (const workers of [2, 3, 8]) expect((await texture(workers, how)).digest, `${workers} workers`).toBe(one.digest)
  })

  it("asks a worker's GPU no more once it failed", async () => {
    const { devices, lines } = await texture(2, { loses: 1 })
    expect(devices).toBe(2)
    expect(lines.filter((l) => /device lost/.test(l))).toHaveLength(2)
  })

  describe('with no speed of this computer kept', () => {
    const KEY = 'websfm.compute.machineProfile'
    const keptRates = () => JSON.parse(at.kept.get(KEY) ?? 'null')?.rates.texture ?? null
    beforeEach(() => at.kept.clear())

    it('times each processor on all workers at once, keeps the rates, and stays on the GPU', async () => {
      const { digest, asked } = await texture(3, { plan: null })
      expect(asked.filter((op) => op.startsWith('textureMeasure'))).toEqual(
        ['load', 'start cpu', 'run cpu', 'start gpu', 'run gpu', 'end'].flatMap((p) =>
          Array(3).fill(`textureMeasure ${p}`),
        ),
      )
      expect(keptRates()).toMatchObject({ workers: 3, unitCost: { cpu: 2 * N * N } })
      expect(keptRates().gpu).toBeGreaterThan(0)
      expect(keptRates().cpu).toBeGreaterThan(0)
      // (whichever of the two was the faster)
      expect(digest).toBe((await texture(3)).digest)
    })

    it('keeps nothing of a measurement that is cancelled', async () => {
      const fails = (_, { phase, side }) => phase === 'run' && side === 'gpu'
      await expect(texture(3, { plan: null, fails })).rejects.toThrow('cancelled')
      expect(keptRates()).toBe(null)
    })
  })
})
