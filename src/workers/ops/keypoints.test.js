import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { initSync, Detection } from '../../wasm/detection/sift.js'
import { detectSift } from '../../core/features/sift.js'
import { capOrder } from '../../core/features/keypointCap.js'
import { planTiles, tileOwns, sliceRaster, SIFT_TILE_ALIGN } from '../../core/features/tiling.js'
import { rootSiftInPlace, rootSiftToU8 } from '../../core/features/siftDescriptors.js'
import { KP_STRIDE } from '../../core/features/keypoints.js'
import { beginMatcher } from '../../core/features/bruteforce.js'
import { makeKeypointOps } from './keypoints.js'

// A mask here is a function (w, h) → lookup, so no canvas is needed.
vi.mock('../../utils/maskCanvas.js', () => ({ buildMaskLookup: async (mask, w, h) => mask(w, h) }))

vi.mock('../../core/features/bruteforce.js', async (real) => ({ ...(await real()), beginMatcher: vi.fn() }))

beforeAll(async () => {
  const url = new URL('../../wasm/detection/sift_bg.wasm', import.meta.url)
  initSync({ module: readFileSync(fileURLToPath(url)) })
  // The module's warm-up describes its own image once; not part of what is counted below.
  await detectSift(new Uint8Array(64), 4, 4)
})
afterEach(() => vi.restoreAllMocks())

const W = 320,
  H = 240

// Value noise; its left half repeats every 64 px, so many keypoints tie in scale and
// response.
function texture() {
  const rgba = new Uint8ClampedArray(W * H * 4)
  const hash = (x, y) => (((x * 374761393 + y * 668265263) ^ (x * 1274126177)) >>> 0) % 256
  const mix = (a, b, t) => a + (b - a) * t
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x / 8),
        y0 = Math.floor(y / 8),
        tx = x / 8 - x0,
        at = (i, j) => (x < W / 2 ? hash(i % 8, j % 8) : hash(i, j))
      const top = mix(at(x0, y0), at(x0 + 1, y0), tx),
        bottom = mix(at(x0, y0 + 1), at(x0 + 1, y0 + 1), tx)
      const v = mix(top, bottom, y / 8 - y0)
      rgba.set([v, v, v, 255], (y * W + x) * 4)
    }
  return rgba
}

const data = texture()
const raster = { data, width: W, height: H, scale: 1, natW: W, natH: H }
const { detect } = makeKeypointOps({ rasterize: async () => ({ ...raster }) })
// Masks the top third.
const mask = (w, h) => new Uint8Array(w * h).fill(1, 0, w * Math.floor(h / 3))
const masked = (y) => Math.round(y) < Math.floor(H / 3)

const placeKey = (x, y, response) => `${Math.fround(x)} ${Math.fround(y)} ${response}`

// Every keypoint of one raster with its stored descriptor, from the detector's full output;
// of a tile, those in its core, in the photo's coordinates.
async function described(rgba, width, height, tile = null) {
  const dx = tile?.x ?? 0,
    dy = tile?.y ?? 0
  const { flat } = await detectSift(rgba, width, height, { maxKeypoints: 0 })
  const all = Array.from({ length: (flat.length - 2) / 133 }, (_, i) => {
    const [x, y, scale, response] = flat.subarray(i * 133, i * 133 + 4)
    const desc = rootSiftToU8(rootSiftInPlace(flat.slice(i * 133 + 5, (i + 1) * 133), 128))
    return { key: placeKey(x + dx, y + dy, response), x: x + dx, y: y + dy, scale, response, desc: desc.join() }
  })
  return tile ? all.filter((f) => tileOwns(tile, f.x, f.y)) : all
}

const TILED = { tiling: 'manual', tileSize: 176, overlap: 64 }

describe('SIFT detection', () => {
  it.each([
    { name: 'under the limit', maxKeypoints: 10000 },
    { name: 'over the limit', maxKeypoints: 60 },
    { name: 'no limit', maxKeypoints: 0 },
    { name: 'masked, over the limit', maxKeypoints: 60, mask },
    { name: 'in tiles', maxKeypoints: 10000, ...TILED },
    { name: 'in tiles, masked, over the limit', maxKeypoints: 60, mask, ...TILED },
  ])('$name: gives each kept keypoint its own descriptor and describes no others first', async (c) => {
    const describeCalls = vi.spyOn(Detection.prototype, 'describe')
    const { result } = await detect(['photo', { capRule: 'coarse-first', faintRetry: false, ...c }])
    const describedCount = describeCalls.mock.calls.reduce((n, [indices]) => n + indices.length, 0)
    const got = Array.from({ length: result.keypoints.data.length / KP_STRIDE }, (_, i) => {
      const k = result.keypoints.data.subarray(i * KP_STRIDE, (i + 1) * KP_STRIDE)
      return { key: placeKey(k[0], k[1], k[5]), desc: result.descriptors.subarray(i * 128, (i + 1) * 128).join() }
    })

    const tiles = c.tiling ? planTiles(W, H, c.tileSize, c.overlap, { align: SIFT_TILE_ALIGN }) : []
    const full = c.tiling
      ? (await Promise.all(tiles.map((t) => described(sliceRaster(data, W, H, t), t.w, t.h, t)))).flat()
      : await described(data, W, H)
    const byPlace = new Map(full.map((f) => [f.key, f.desc]))
    expect(got.length).toBeGreaterThan(20)
    for (const k of got) expect(k.desc).toBe(byPlace.get(k.key))

    if (c.tiling) {
      // Each tile may describe up to the limit; the seam step and the global cap drop more.
      expect(describedCount).toBeGreaterThanOrEqual(got.length)
      expect(describedCount).toBeLessThanOrEqual(c.maxKeypoints ? tiles.length * c.maxKeypoints : full.length)
    } else {
      expect(describedCount).toBe(got.length)
      // The same keypoints in the same order as choosing from the full detection.
      const usable = full.filter((f) => !(c.mask && masked(f.y)))
      const kept = capOrder(usable, c.maxKeypoints, 'coarse-first').map((i) => usable[i].key)
      expect(got.map((k) => k.key)).toEqual(kept)
    }
  })
  it('gets the matcher ready while the photo is read', async () => {
    let readAfter = null
    const rasterize = async () => {
      readAfter = beginMatcher.mock.calls.length
      return { ...raster }
    }
    beginMatcher.mockClear()
    await makeKeypointOps({ rasterize }).detect(['photo', { faintRetry: false }])
    expect(readAfter).toBe(1)
  })
})
