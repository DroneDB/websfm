import { describe, expect, it } from 'vitest'
import { fisheyeCanvas } from '../products/undistort.js'
import { DENSE_TUNING } from '../tuning.js'
import { depthPreflight, sizeOfMaps } from './depthPreflight.js'
import { planDepthTiles, sourceCropRect } from './depthTiles.js'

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

describe('the plan of a map in tiles', () => {
  const I3 = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const [width, height, tilePx] = [8000, 6000, 2048]
  const K = { fx: 6000, fy: 6000, cx: 4000, cy: 3000 }
  // Two photos straight down from 100 over level ground, 60 apart.
  const images = [0, 60].map((x, i) => photo(`${i}`, width, height, { K, R: I3, t: [-x, 0, 0] }))
  const settings = { maxDim: width, maxSources: 1, tilePx, streamMaps: true }
  const layerOf = (depths) => {
    const { proj } = depthPreflight({ images, uses: [[0, 1]], depths, nMaps: 1, settings, onGpu: true })
    const tile = (tilePx + 2 * DENSE_TUNING.depthTileOverlap) ** 2
    return (proj.gpu - 48 * tile) / 4
  }

  it.each([
    ['the range of the tie points', 95, 105],
    ['a search down to 0.6 of the height', 60, 105],
  ])('holds the crop of a source that a tile takes over %s', (_, depthMin, depthMax) => {
    const crops = planDepthTiles(width, height, tilePx, DENSE_TUNING.depthTileOverlap).flatMap((rect) => {
      const pose = { refK: K, srcK: K, R: I3, t: [-60, 0, 0] }
      const r = sourceCropRect({ ...pose, rect, dMin: depthMin, dMax: depthMax, srcW: width, srcH: height })
      return r ? [(r.x1 - r.x0) * (r.y1 - r.y0)] : []
    })
    const layer = layerOf(() => ({ depthMin, depthMax }))
    expect(layer).toBeGreaterThanOrEqual(Math.max(...crops))
    expect(layer).toBeLessThan(1.1 * Math.max(...crops))
  })
})
