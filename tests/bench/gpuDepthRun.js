// A whole Full-method depth run (first pass with its planar prior, then the geometric pass
// over its saved maps) through the depth worker's own op, on a software GPU, so that a
// check can compare the maps it makes with helper workers, two maps in flight and planes
// kept on the GPU against those it makes without (tests/browser/gpu-depth.spec.js).
import { makeDenseOps } from '/src/workers/ops/dense.js'
import { rasterize } from '/src/workers/rasterize.js'
import { ensureDevice } from '/src/workers/gpu/device.js'
import { DENSE_TUNING } from '/src/core/tuning.js'
import { packSparseForDense } from '/src/core/dense/sparseInput.js'
import { serializeDepthMap } from '/src/core/dense/depthMapCodec.js'
import { SparsePoints } from '/src/core/sfm/sparsePoints.js'
import { buildBorderMask } from '/src/utils/maskCanvas.js'

// Six cameras side by side, looking at a textured plane at z = 5; two photos have a mask.
const W = 160,
  H = 120,
  K = { fx: 150, fy: 150, cx: W / 2, cy: H / 2 }
const R = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const shade = (x, y) => {
  const n = Math.sin(Math.floor(x * 14) * 127.1 + Math.floor(y * 14) * 311.7) * 43758.5453
  return Math.floor((n - Math.floor(n)) * 256)
}

async function photo(i) {
  const data = new ImageData(W, H)
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      const x = 0.3 * i + (5 * (u - K.cx)) / K.fx,
        y = (5 * (v - K.cy)) / K.fy
      data.data.set([shade(x, y), shade(y, x), shade(x + 1, y), 255], 4 * (v * W + u))
    }
  const canvas = new OffscreenCanvas(W, H)
  canvas.getContext('2d').putImageData(data, 0, 0)
  return URL.createObjectURL(await canvas.convertToBlob({ type: 'image/png' }))
}

const images = Promise.all(
  [0, 1, 2, 3, 4, 5].map(async (i) => ({
    uuid: `u${i}`,
    name: `${i}.png`,
    url: await photo(i),
    mask: i % 3 === 1 ? await buildBorderMask(W, H, { top: 9, right: 14, bottom: 6, left: 11 }) : null,
    R,
    t: [-0.3 * i, 0, 0],
    K,
    width: W,
    height: H,
  })),
)

const sparse = (all) =>
  packSparseForDense(
    SparsePoints.fromRecords(
      Array.from({ length: 150 }, (_, k) => ({
        x: -1.5 + 0.3 * (k % 15),
        y: -1.4 + 0.3 * Math.floor(k / 15),
        z: 5,
        views: new Map(all.map((im) => [im.uuid, k])),
      })),
    ),
  )

const hex = async (plane) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', plane))].map((b) => b.toString(16).padStart(2, '0')).join('')

// → { digests: per map its four planes, after each pass, log: the run's lines }.
window.run = async ({ helpers, gpuCacheBytes }) => {
  if (!(await ensureDevice({ allowSoftware: true }))) return null
  DENSE_TUNING.depthHelperWorkers = helpers
  DENSE_TUNING.depthGpuCacheBytes = gpuCacheBytes
  const all = await images
  const worker = makeDenseOps({ rasterize })
  const log = [],
    digests = []
  const pass = async (extra = {}) => {
    const maps = []
    const settings = {
      maxDim: W,
      maxSources: 4,
      iterations: 2,
      coarseLong: 80,
      useGpu: true,
      geomPass: true,
      planarPrior: true,
      viewSelection: 'acmh',
      streamMaps: true,
      memBudgetBytes: 2 * 1024 ** 3,
    }
    await worker.computeDepthMaps([{ images: all, sparse: sparse(all), settings, ...extra }], {
      emit: (ev, [a]) => {
        if (ev === 'map') maps.push(a)
        if (ev === 'log') log.push(a)
      },
    })
    maps.sort((a, b) => a.uuid.localeCompare(b.uuid))
    for (const m of maps)
      for (const [plane, bytes] of Object.entries(m.stored.buffers))
        digests.push(`${m.uuid} ${plane} ${await hex(new Uint8Array(bytes))}`)
    return maps
  }
  const first = await pass()
  const geomFrom = first.map((m) => {
    const { meta, buffers } = serializeDepthMap(m)
    const files = Object.fromEntries(Object.entries(buffers).map(([k, b]) => [k, b && new Blob([b])]))
    return { ...meta, name: m.name, files }
  })
  await pass({ geomFrom })
  return { digests, log }
}
window.runReady = true
