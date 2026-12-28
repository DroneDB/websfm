import { describe, expect, it } from 'vitest'
import { fisheyeCanvas } from '../products/undistort.js'
import { sizeOfMaps } from './depthPreflight.js'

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
