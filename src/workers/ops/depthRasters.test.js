import { afterEach, describe, it, expect, vi } from 'vitest'
import { createRasterCache, createKeptRasters, depthToPng, prepareRaster } from './depthRasters.js'
import { rgbaToGray } from '../../core/sfm/geometry.js'
import { projectDensePeakBytes, keptPhotoBytes } from '../../core/dense/memBudget.js'
import { createPlaneRoom, planeBeside } from '../../core/dense/keptPlanes.js'
import { LOCAL_MIN_BYTES, setBigArrayCaps, transferList } from '../../core/bigArray.js'
import { MAX_BUFFER_BYTES } from '../../core/bufferLimit.js'
import { halfGray, halfMask } from '../../core/dense/depthMap.js'
import { maskTexels } from '../gpu/maskTexels.js'

// Three images, each the others' source: every raster is held at once. `kind` per url:
// 'grey' decodes as RGBA with R = G = B, 'channel' as a grey pyramid's one channel,
// 'colour' as RGBA.
const W = 40,
  H = 30
function fakeRasterize(kind) {
  return async (url) => {
    const n = W * H
    if (kind[url] === 'channel') {
      const channel = new Uint8Array(n)
      for (let i = 0; i < n; i++) channel[i] = (i * 7) & 255
      return { data: null, channel, width: W, height: H, scale: 1, scaleXY: [1, 1] }
    }
    const data = new Uint8ClampedArray(4 * n)
    for (let i = 0; i < n; i++) {
      const v = (i * 7) & 255
      data[4 * i] = v
      data[4 * i + 1] = kind[url] === 'colour' ? (v * 3) & 255 : v
      data[4 * i + 2] = v
      data[4 * i + 3] = 255
    }
    return { data, width: W, height: H, scale: 1, scaleXY: [1, 1] }
  }
}
const K = { fx: 50, fy: 50, cx: W / 2, cy: H / 2 }
function cacheOf(kind) {
  const images = Object.keys(kind).map((url, i) => ({ uuid: `u${i}`, url, K, width: W, height: H, mask: null }))
  const srcUuidsByImg = new Map(images.map((_, i) => [i, images.filter((_, j) => j !== i).map((im) => im.uuid)]))
  const cache = createRasterCache({
    rasterize: fakeRasterize(kind),
    images,
    order: images.map((_, i) => i),
    srcUuidsByImg,
    maxDim: 100,
  })
  return { cache, images }
}

describe('createRasterCache: a grey raster', () => {
  it('is held as its one channel, which is its grey plane: the value itself', async () => {
    const { cache, images } = cacheOf({ a: 'grey', b: 'channel' })
    for (const im of images) {
      const { r, gray } = await cache.prepare(im)
      expect(r.data).toBe(null)
      expect(gray).toBe(r.channel)
      for (let i = 0; i < W * H; i++) expect(gray[i]).toBe((i * 7) & 255)
    }
  })

  it('a colour raster keeps RGBA and its weighted grey', async () => {
    const { cache, images } = cacheOf({ c: 'colour' })
    const { r, gray } = await cache.prepare(images[0])
    expect(Array.from(gray)).toEqual(Array.from(rgbaToGray(r.data, W, H)))
  })

  it('the plan charges a grey set at least what the cache holds of it', async () => {
    const kind = { a: 'grey', b: 'channel', c: 'grey' }
    const { cache, images } = cacheOf(kind)
    for (const im of images) await cache.prepare(im)
    // Each grey raster holds its channel alone (no mask here).
    expect(cache.ledger.peak()).toBe(3 * W * H)
    const plan = projectDensePeakBytes({
      nImages: 3,
      maxDim: 100,
      pixels: [W * H, W * H, W * H],
      grey: [true, true, true],
    })
    expect(plan.raster).toBeGreaterThanOrEqual(cache.ledger.peak())
  })
})

describe('createKeptRasters', () => {
  const job = (url, maskBytes = null) => ({
    uuid: url,
    url,
    maxDim: 100,
    meta: { K },
    mask: maskBytes == null ? null : { size: maskBytes },
  })

  it('gives a colour photo back as its grey plane and mask, without its colours', async () => {
    const rasterize = fakeRasterize({ c: 'colour' })
    const made = await prepareRaster(rasterize, job('c'))
    const kept = createKeptRasters()
    kept.start(keptPhotoBytes(W * H, false))
    const used = kept.keep(job('c'), made)
    expect(used.gray).toEqual(made.gray)
    expect(used.r.data).toBe(made.r.data)
    expect(kept.bytes).toBe(keptPhotoBytes(W * H, false))
    const back = kept.get(job('c'))
    expect(back.gray).toBe(used.gray)
    expect(back.r).toMatchObject({ data: null, width: W, height: H })
    expect(back.ms).toBe(null)
    // Another mask, another preparation: not this one.
    expect(kept.get(job('c', 7))).toBe(null)
  })

  it('keeps no more than its limit, and nothing once started again', async () => {
    const rasterize = fakeRasterize({ a: 'colour', b: 'colour' })
    const kept = createKeptRasters()
    kept.start(keptPhotoBytes(W * H, false))
    for (const url of ['a', 'b']) kept.keep(job(url), await prepareRaster(rasterize, job(url)))
    expect(kept.get(job('a'))).not.toBe(null)
    expect(kept.get(job('b'))).toBe(null)
    kept.start(0)
    expect(kept.get(job('a'))).toBe(null)
  })
})

describe('the photos of a very large project', () => {
  // Buffers of up to about 1 MB keep their addresses in the browser's pool once freed
  // (core/dense/keptPlanes.js): 3,000 photos of 1000 × 750 pixels left too little of it.
  it('stand in a few large buffers, with their masks and all that the maps derive from them', () => {
    const n = 3000
    const size = keptPhotoBytes(W * H, true)
    const kept = createKeptRasters()
    kept.start(n * size)
    const buffers = new Set()
    for (let i = 0; i < n; i++) {
      const gray = new Uint8Array(W * H).fill(i & 255)
      const mask = new Uint8Array(W * H)
      mask[i % (W * H)] = 1
      const made = { r: { channel: gray, width: W, height: H }, mask, gray, ms: {} }
      const used = kept.keep({ uuid: `u${i}`, maxDim: W, meta: null, mask: null }, made)
      expect(used.r.channel).toBe(used.gray)
      const derived = [halfGray(used.gray, W, H).gray, halfMask(used.mask, W, H), maskTexels(used.mask, W, H).texels]
      expect(derived[2]).toEqual(maskTexels(mask, W, H).texels)
      for (const plane of [used.gray, used.mask, ...derived]) buffers.add(plane.buffer)
    }
    expect(kept.bytes).toBe(n * size)
    expect(buffers.size).toBe(1)
    // The last photo's planes did not write into the first one's.
    expect(kept.get({ uuid: 'u0', maxDim: W, meta: null, mask: null }).gray).toEqual(new Uint8Array(W * H))
  })

  it.each([
    ['outside the pool, in wasm memory, where they take a block of it', LOCAL_MIN_BYTES, []],
    ['in one buffer of the pool where they are few', 2 ** 20, [2 ** 20]],
  ])('stand %s', (_, limit, inPool) => {
    const kept = createKeptRasters()
    kept.start(limit)
    const gray = new Uint8Array(W * H)
    const made = { r: { channel: gray, width: W, height: H }, mask: gray, gray, ms: {} }
    const used = kept.keep({ uuid: 'a', maxDim: W, meta: null, mask: null }, made)
    // Only a buffer of the pool can be transferred.
    expect(transferList([used.gray, used.mask]).map((b) => b.byteLength)).toEqual(inPool)
  })

  it('go on in another block where the first has no room left for one, none cut in two', () => {
    const room = createPlaneRoom(100, { blockBytes: 25 })
    const photos = [1, 2, 3, 4].map((v) => {
      const [gray, mask] = room.keep([new Uint8Array(6).fill(v), v % 2 ? new Uint8Array(2).fill(v) : null], 10)
      return [gray, mask, planeBeside(gray, 2).fill(v)].filter(Boolean)
    })
    // Two photos of 10 bytes in a block of 25, and what they hold is still theirs.
    expect(photos.map((planes) => new Set(planes.map((p) => p.buffer)).size)).toEqual([1, 1, 1, 1])
    const [a, b, c, d] = photos.map(([gray]) => gray.buffer)
    expect([a === b, b === c, c === d]).toEqual([true, false, true])
    photos.forEach((planes, i) => expect(new Set(planes.flatMap((p) => [...p]))).toEqual(new Set([i + 1])))
  })

  it('are decoded again from the one on that the browser gives no memory for', () => {
    setBigArrayCaps({ wasm: false })
    let refused = 0
    const kept = createKeptRasters()
    kept.start(2 ** 40, () => refused++)
    // More than one buffer holds: the browser's own refusal.
    const gray = { length: MAX_BUFFER_BYTES }
    const made = { r: { data: null }, mask: null, gray, ms: {} }
    for (const uuid of ['a', 'b']) expect(kept.keep({ uuid, maxDim: W, meta: null, mask: null }, made)).toBe(made)
    setBigArrayCaps()
    expect([refused, kept.bytes]).toEqual([1, 0])
  })
})

describe('photos given as Files', () => {
  // Two photos stored under one name, one grey and one colour: nothing of the File tells
  // them apart, and every File reads as "[object File]" as a key.
  const files = [new File([], 'photo.jpg'), new File([], 'photo.jpg')]
  const rasterize = async (file) => fakeRasterize({ a: 'grey', b: 'colour' })(file === files[0] ? 'a' : 'b')
  const images = files.map((url, i) => ({ uuid: `u${i}`, url, K, width: W, height: H, mask: null }))

  it('each keep their own raster, in the run and for the pass after it', async () => {
    const kept = createKeptRasters()
    kept.start(2 * keptPhotoBytes(W * H, false))
    const cache = createRasterCache({
      rasterize,
      images,
      order: [0, 1],
      srcUuidsByImg: new Map([
        [0, ['u1']],
        [1, ['u0']],
      ]),
      maxDim: 100,
      load: async (job) => {
        const made = await prepareRaster(rasterize, job)
        return kept.keep(job, made)
      },
    })
    const [first, second] = [await cache.prepare(images[0]), await cache.prepare(images[1])]
    expect(second.gray).not.toEqual(first.gray)
    // One byte a pixel for the grey one, five for the colour one.
    expect(cache.ledger.peak()).toBe(6 * W * H)
    // A later call gets copies of the files, and takes each photo back by its uuid.
    const again = (i) => ({ uuid: `u${i}`, url: new File([], 'photo.jpg'), maxDim: 100 })
    const meta = { K, dist: null, selfCal: null, fid: null, rs: null, refraction: null, photo: { width: W, height: H } }
    expect(kept.get({ ...again(0), meta, mask: null }).gray).toBe(first.gray)
    expect(kept.get({ ...again(1), meta, mask: null }).gray).toBe(second.gray)
  })
})

describe('depthToPng', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('gives the ground its colours beside a few depths far off it, and leaves holes clear', async () => {
    let shown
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
          return { putImageData: (img) => (shown = img.data) }
        }
        convertToBlob() {
          return Promise.resolve(new Blob([]))
        }
      },
    )
    // Ground from 100 to 102 away, left to right; a patch at 60 and one at 300 in the first
    // row, and a hole.
    const depth = new Float32Array(W * H).map((_, i) => 100 + (2 * (i % W)) / (W - 1))
    depth.fill(60, 0, 4)
    depth.fill(300, 4, 8)
    depth[8] = 0
    await depthToPng(depth, W, H)
    const at = (u, v) => [...shown.subarray(4 * (v * W + u), 4 * (v * W + u) + 4)]
    const [near, middle, far] = [0, W / 2, W - 1].map((u) => at(u, H - 1))
    expect(near[0]).toBeGreaterThan(near[2] + 100)
    expect(middle[1]).toBeGreaterThan(200)
    expect(far[2]).toBeGreaterThan(far[0] + 100)
    // What lies past the ends has their colour.
    expect(at(0, 0)[0]).toBeGreaterThan(at(0, 0)[2] + 100)
    expect(at(4, 0)[2]).toBeGreaterThan(at(4, 0)[0] + 100)
    expect(at(8, 0)[3]).toBe(0)
  })
})
