import { describe, expect, it } from 'vitest'
import { fisheyeCanvas } from '../products/undistort.js'
import { DENSE_TUNING } from '../tuning.js'
import { setBigArrayCaps } from '../bigArray.js'
import { depthPreflight, localPlaneBudget, sizeOfMaps } from './depthPreflight.js'
import { relativePose } from './denseGeometry.js'
import { planSourceTiles, sourceCropRect, sourceLayers, sourceMargin } from './depthTiles.js'

const photo = (uuid, width, height, extra = {}) => ({ uuid, width, height, ...extra })

describe('sizeOfMaps', () => {
  const large = photo('a', 4000, 3000),
    upright = photo('b', 3001, 4001),
    small = photo('c', 640, 480)
  const film = photo('f', 2000, 2000, { fid: {} })
  const lens = { fisheye: true, k1: 0, k2: 0, k3: 0, k4: 0 }
  const fisheye = photo('e', 4000, 3000, { K: { fx: 1500, fy: 1500, cx: 2000, cy: 1500 }, dist: lens })
  const map = (im, width, height) => ({ uuid: im.uuid, width, height })
  it.each([
    ['one photo made smaller', [large], [map(large, 1000, 750)], 1000],
    ['with one not enlarged', [large, small], [map(large, 1000, 750), map(small, 640, 480)], 1000],
    ['only photos at their own size', [large, small], [map(small, 640, 480)], 640],
    ['wide and upright', [large, upright], [map(large, 1000, 750), map(upright, 750, 1000)], 1000],
    ['a film scan, which is enlarged', [film], [map(film, 2500, 2500)], 2500],
    ['of two runs', [large, upright], [map(large, 1000, 750), map(upright, 900, 1200)], null],
    ['made smaller beside one that would be too', [large, small], [map(large, 600, 450), map(small, 640, 480)], null],
  ])('%s', (_, images, maps, size) => expect(sizeOfMaps(images, maps)).toBe(size))

  it('a fisheye, whose maps are of a canvas wider than the photo', () => {
    const canvas = fisheyeCanvas(fisheye.K, fisheye.dist, fisheye.width, fisheye.height)
    expect(canvas.width).toBeGreaterThan(1.2 * fisheye.width)
    const at = (n) => Math.round(n / 4)
    expect(sizeOfMaps([fisheye, large], [map(fisheye, at(canvas.width), at(canvas.height))])).toBe(1000)
  })
})

describe('localPlaneBudget', () => {
  const GiB = 2 ** 30
  // A step of 24 GiB, 12 of them in buffers, over the maps of a 61 MP photo.
  const step = { memBudgetBytes: 12 * GiB, ramBudgetBytes: 24 * GiB }
  it.each([
    ['at High, whose planes stay buffers', 4752 * 3168, true, 12],
    ['at Ultra, whose planes go into wasm memory', 9504 * 6336, true, 24],
    ['at Ultra in a browser without it', 9504 * 6336, false, 12],
  ])('%s', (_, pixels, wasm, gib) => {
    setBigArrayCaps({ wasm })
    const budget = localPlaneBudget(step, 4 * pixels)
    setBigArrayCaps()
    expect(budget).toBe(gib * GiB)
  })
})

describe('the plan of a map in tiles', () => {
  const [width, height, tilePx] = [8000, 6000, 2048]
  const K = { fx: 6000, fy: 6000, cx: 4000, cy: 3000 }
  const overlap = DENSE_TUNING.depthTileOverlap
  const settings = { maxDim: width, maxSources: 1, tilePx, streamMaps: true }
  // Photos straight down over level ground, 100 below the first: `x` along the flight, `up`
  // higher than it, turned by `turn` degrees.
  const photoAt = (uuid, { x = 0, up = 0, turn = 0 }) => {
    const [c, s] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)]
    const R = [
      [c, -s, 0],
      [s, c, 0],
      [0, 0, 1],
    ]
    return photo(uuid, width, height, { K, R, t: [-c * x, -s * x, up] })
  }
  const planOf = (images, range, more = {}, onGpu = true) =>
    depthPreflight({
      images,
      uses: [[0, 1]],
      depths: range && (() => ({ depthMin: range[0], depthMax: range[1] })),
      nMaps: 1,
      settings: { ...settings, ...more },
      onGpu,
    }).proj
  const layerOf = (proj) => (proj.gpu - 48 * (tilePx + 2 * overlap) ** 2) / 4

  it.each([
    ['the range of the tie points', { x: 60 }, [95, 105]],
    ['a search down to 0.6 of the height', { x: 60 }, [60, 105]],
    ['photos turned by 45 degrees', { x: 30, turn: 45 }, [95, 105]],
    ['a turned photo and the wider search', { x: 30, turn: 30 }, [60, 105]],
    ['a photo taken from nearer the ground', { x: 20, up: -30 }, [95, 105]],
  ])('holds the crop of a source that a tile takes over %s', (_, place, [dMin, dMax]) => {
    const images = [photoAt('a', {}), photoAt('b', place)]
    const pose = { refK: K, srcK: K, ...relativePose(...images) }
    const search = { ...pose, dMin, dMax, srcW: width, srcH: height, margin: sourceMargin(3) }
    const most = Math.max(
      ...planSourceTiles(width, height, tilePx, overlap, (rect) => [sourceCropRect({ ...search, rect })]).map(
        ({ rects }) => sourceLayers(rects).layerPixels,
      ),
    )
    const layer = layerOf(planOf(images, [dMin, dMax]))
    expect(layer).toBeGreaterThanOrEqual(most)
    expect(layer).toBeLessThan(1.1 * most)
  })

  // The crops are cut in the worker's memory, whichever processor reads them; for the CPU's
  // kernel they are also packed, and copied into its WebAssembly memory, which is no buffer.
  it.each([
    ['the GPU', true, 1, 1],
    ['the CPU', false, 3, 2],
  ])('holds those crops in memory beside %s', (_, onGpu, held, inBuffers) => {
    const images = [photoAt('a', {}), photoAt('b', { x: 60 })]
    const layer = layerOf(planOf(images, [60, 105]))
    for (const [more, bytes] of [
      [{}, 2],
      [{ geomPass: true }, 6],
    ]) {
      const { crops, wasm, tiles, store, pool, total } = planOf(images, [60, 105], { ...more, wasmPlanes: true }, onGpu)
      expect(crops).toBeCloseTo(held * bytes * layer, -1)
      expect(total - pool).toBeCloseTo(store + tiles + wasm + (held - inBuffers) * bytes * layer, -1)
      expect(planOf(images, [60, 105], { ...more, tilePx: 0 }, onGpu).crops).toBe(0)
    }
    // Where the depths are not known, a crop may be the whole photo.
    expect(planOf(images, null, {}, onGpu).crops).toBe(held * 2 * width * height)
  })
})
