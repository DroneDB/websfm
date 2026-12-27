import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { makeDenseOps } from './dense.js'
import { packSparseForDense } from '../../core/dense/sparseInput.js'
import { serializeDepthMap } from '../../core/dense/depthMapCodec.js'
import { keptPhotoBytes } from '../../core/dense/memBudget.js'
import { SparsePoints } from '../../core/sfm/sparsePoints.js'

// The preview PNG needs a canvas, which Node lacks: a stand-in that encodes nothing.
beforeAll(async () => {
  const wasm = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
  await initRecon({ module_or_path: await readFile(fileURLToPath(wasm)) })
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(w, h) {
        this.data = new Uint8ClampedArray(4 * w * h)
      }
    },
  )
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { putImageData() {} }
      }
      convertToBlob() {
        return Promise.resolve(new Blob([]))
      }
    },
  )
})
afterAll(() => vi.unstubAllGlobals())

// Four cameras side by side, looking at a textured plane at z = 5.
const W = 64,
  H = 48,
  K = { fx: 60, fy: 60, cx: W / 2, cy: H / 2 }
const R = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const images = [0, 1, 2, 3].map((i) => ({
  uuid: `u${i}`,
  name: `${i}.jpg`,
  url: `${i}`,
  mask: null,
  R,
  t: [-0.4 * i, 0, 0],
  K,
  width: W,
  height: H,
}))
const shade = (x, y) => {
  const n = Math.sin(Math.floor(x * 12) * 127.1 + Math.floor(y * 12) * 311.7) * 43758.5453
  return Math.floor((n - Math.floor(n)) * 256)
}
async function rasterize(url) {
  const data = new Uint8ClampedArray(4 * W * H)
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      const x = 0.4 * Number(url) + (5 * (u - K.cx)) / K.fx,
        y = (5 * (v - K.cy)) / K.fy
      data.set([shade(x, y), shade(y, x), shade(x + 1, y), 255], 4 * (v * W + u))
    }
  return { data, width: W, height: H, scale: 1, scaleXY: [1, 1] }
}
const sparse = () =>
  packSparseForDense(
    SparsePoints.fromRecords(
      Array.from({ length: 80 }, (_, k) => ({
        x: -1 + 0.4 * (k % 10),
        y: -1.2 + 0.3 * Math.floor(k / 10),
        z: 5,
        views: new Map(images.map((im) => [im.uuid, k])),
      })),
    ),
  )
const settings = {
  maxDim: W,
  maxSources: 3,
  iterations: 1,
  useGpu: false,
  geomPass: true,
  planarPrior: false,
  cpuDepthThreads: false,
  memBudgetBytes: 1024 ** 3,
}

async function run(ops, extra = {}) {
  const said = { maps: [], reserved: 0, log: [] }
  const emit = (ev, [a]) => {
    if (ev === 'map') said.maps.push(a)
    if (ev === 'reserve') said.reserved = a.bytes
    if (ev === 'log') said.log.push(a)
  }
  await ops.computeDepthMaps([{ images, sparse: sparse(), settings: { ...settings, streamMaps: true }, ...extra }], {
    emit,
  })
  return said
}
const savedFiles = (maps) =>
  maps.map((m) => {
    const { meta, buffers } = serializeDepthMap(m)
    const files = Object.fromEntries(Object.entries(buffers).map(([k, b]) => [k, b && new Blob([b])]))
    return { ...meta, name: m.name, files }
  })
const decoded = (said) => said.log.find((m) => m.startsWith('Depth maps: time')).match(/(\d+) rasters decoded/)[1]

describe('computeDepthMaps, a geometric pass after the first one', () => {
  it('decodes no photo again and reserves the photos kept for it, with the same maps', async () => {
    const worker = makeDenseOps({ rasterize })
    const first = await run(worker)
    expect(decoded(first)).toBe('4')
    const geomFrom = savedFiles(first.maps)
    const second = await run(worker, { geomFrom })
    const fresh = await run(makeDenseOps({ rasterize }), { geomFrom })
    expect([decoded(second), decoded(fresh)]).toEqual(['0', '4'])
    expect(second.reserved - fresh.reserved).toBe(4 * keptPhotoBytes(W * H, false))
    for (const [i, map] of second.maps.entries())
      for (const [plane, bytes] of Object.entries(map.stored.buffers))
        expect(new Uint8Array(bytes), plane).toEqual(new Uint8Array(fresh.maps[i].stored.buffers[plane]))
  })
})
