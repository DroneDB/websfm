// A texture run as the app makes it, in one Node process: the store's run over a pool of
// workers that are the real ops (workers/ops/texture.js), each with its own state, and
// messages that are copied.

import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createMeshTexture } from './meshTexture.js'
import { photoDecoder, posted } from './orthoRun.testutil.js'
import { projectVertices, rasterizeDepth } from '../../core/products/texture/visibility.js'

const at = vi.hoisted(() => ({ workers: 1, call: null, plan: null, gpu: null }))
vi.mock('../../workers/computeClient.js', () => {
  const op = (name) => (input, hooks) => at.call(name, input, hooks)
  return {
    get POOL_SIZE() {
      return at.workers
    },
    ...Object.fromEntries(
      ['Begin', 'Visibility', 'Layout', 'Bake', 'BakeAdd', 'Finish', 'Abort'].map((s) => [
        `texture${s}`,
        op(`texture${s}`),
      ]),
    ),
    isAbort: () => false,
    throwIfCancelled: () => {},
  }
})
vi.mock('../stepDecision.js', () => ({ planStep: async () => at.plan, decisionText: () => '' }))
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
// `broken`: a view that it draws wrong all over, and the other from that place.
const gpuPass =
  ({ broken = null }) =>
  (P, idx) => ({
    async render(cam, grid) {
      const depth = rasterizeDepth(projectVertices(P, cam, grid), idx, grid.width, grid.height)
      const wrong = broken != null && [0, 1].every((i) => cam.t[i] === cameraOf(broken).t[i])
      return depth.map((z, i) => (wrong || Math.imul(i + 1, 0x9e3779b1) >>> 0 < 0.01 * 2 ** 32 ? 0.8 * z : z))
    },
    destroy() {},
  })

/** The texture of the scene with `workers` in the pool. → { digest, lines } */
async function texture(workers, { backend = 'webgpu', gpuShare = null, ...gpu } = {}) {
  const pool = Array.from({ length: workers }, () => makeTextureOps({ rasterize: photoDecoder([], async () => {}) }))
  at.workers = workers
  at.plan = { backend, gpuShare }
  at.gpu = gpuPass(gpu)
  at.call = async (name, input, { worker = 0, onLog, onProgress } = {}) => {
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
  return { digest: hash.digest('hex'), lines }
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
    ['views that the GPU draws wrong', { broken: 2 }],
    ['a fixed share of the views on the GPU', { gpuShare: 0.5 }],
    ['all of them from the CPU', { backend: 'wasm' }],
  ])('is the same with any number of workers: %s', async (_, how) => {
    const one = await texture(1, how)
    for (const workers of [2, 3, 8]) expect((await texture(workers, how)).digest, `${workers} workers`).toBe(one.digest)
  })
})
