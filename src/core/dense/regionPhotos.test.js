import { describe, it, expect } from 'vitest'
import { photosSeeingRegion, mapsToMake, regionDepthRange } from './regionPhotos.js'
import { normalizeRegion, atHeight } from '../products/region.js'

const sub = (a, b) => a.map((v, k) => v - b[k])
const unit = (v) => v.map((x) => x / Math.hypot(...v))
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

// A 1000 × 800 photo (focal 1000 px: half a frame is 0.5 of the distance across, 0.4
// down) taken at C towards `at`, the image's top towards `top`.
function photo(C, at, top = [0, 1, 0]) {
  const z = unit(sub(at, C))
  const x = unit(cross(z, top))
  const R = [x, cross(z, x), z]
  return {
    R,
    t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])),
    K: { fx: 1000, fy: 1000, cx: 499.5, cy: 399.5 },
    width: 1000,
    height: 800,
  }
}
const nadir = (x, y, h = 100) => photo([x, y, h], [x, y, 0])

// A U open to the north: the notch is x 100…200, y 100…300.
const U = [
  [0, 0, 0],
  [300, 0, 0],
  [300, 300, 0],
  [200, 300, 0],
  [200, 100, 0],
  [100, 100, 0],
  [100, 300, 0],
  [0, 300, 0],
]
const prism = (ring, heights, up = [0, 0, 1]) => normalizeRegion({ polygon: { up, ring, heights } })
const square = [
  [0, 0, 0],
  [100, 0, 0],
  [100, 100, 0],
  [0, 100, 0],
]
const sees = (image, region) => photosSeeingRegion([image], region, { margin: 0 }).length === 1

describe('photos that see a region', () => {
  // A nadir photo 100 up covers 100 × 80 of level ground.
  it.each([
    ['inside', nadir(50, 50), true],
    ['with a strip of the area at its edge', nadir(149, 50), true],
    ['just past the edge', nadir(151.5, 50), false],
    ['far away', nadir(900, 900), false],
  ])('a nadir photo %s', (_, image, expected) => {
    expect(sees(image, prism(square, [-1, 1]))).toBe(expected)
  })

  it('a photo over the notch of a concave polygon does not see it, one over an arm does', () => {
    const region = prism(U, [-1, 1])
    expect(sees(nadir(150, 250, 40), region)).toBe(false)
    expect(sees(nadir(250, 250, 40), region)).toBe(true)
    // High enough for its frame to reach both arms from over the notch.
    expect(sees(nadir(150, 250, 120), region)).toBe(true)
  })

  it('an oblique photo sees the area it looks at from outside, not the one behind it', () => {
    const region = prism(square, [-1, 1])
    expect(sees(photo([50, -300, 150], [50, 50, 0], [0, 0, 1]), region)).toBe(true)
    expect(sees(photo([50, -300, 150], [50, -650, 0], [0, 0, 1]), region)).toBe(false)
    // Its horizon view passes high over the area: seen only when the terrain reaches it.
    const level = photo([50, -300, 400], [50, 0, 400], [0, 0, 1])
    expect(sees(level, region)).toBe(false)
    expect(sees(level, prism(square, [-1, 350]))).toBe(true)
  })

  it('terrain higher than the cameras counts', () => {
    // A slope above the flight height, photographed level from below its top.
    const image = photo([50, -200, 100], [50, 0, 100], [0, 0, 1])
    expect(sees(image, prism(square, [230, 260]))).toBe(false)
    expect(sees(image, prism(square, [200, 260]))).toBe(true)
    // A camera inside the volume sees it whichever way it looks.
    expect(sees(photo([50, 50, 100], [50, 50, 500]), prism(square, [0, 200]))).toBe(true)
  })

  it('needs no georeference: the area may stand along any up', () => {
    // The same scene with z as north and y as up.
    const turn = ([x, y, z]) => [x, z, y]
    const region = prism(square.map(turn), [-1, 1], [0, 1, 0])
    const at = (x, y) => photo(turn([x, y, 100]), turn([x, y, 0]), turn([0, 1, 0]))
    expect(sees(at(149, 50), region)).toBe(true)
    expect(sees(at(152, 50), region)).toBe(false)
  })

  it('takes a box as it takes a polygon', () => {
    const box = normalizeRegion({ min: [0, 0, -1], max: [100, 100, 1] })
    const images = [nadir(50, 50), nadir(151.5, 50), nadir(149, 50)]
    expect(photosSeeingRegion(images, box, { margin: 0 })).toEqual([0, 2])
    // The margin (a share of the longer side: 0.02 × 1000 px = 2 m here) takes one more.
    expect(photosSeeingRegion(images, box, { margin: 0.02 })).toEqual([0, 1, 2])
  })

  // A nadir photo 100 up: the area's surface is between 99 and 101 along its axis.
  const away = square.map(([x, y]) => [x + 900, y, 0])
  // What the points inside give: their padded range and the percentiles without padding.
  const inside = (depthMin, lo, hi, depthMax) => ({ depthMin, depthMax, core: [lo, hi] })
  const subject = inside(99.2, 99.4, 100.6, 100.8)
  it.each([
    ['as it was where the region holds it', square, [99.5, 100.5], null, [99.5, 100.5]],
    ['cut to the region where the background is far behind', square, [99.5, 500], null, [99.5, 101]],
    ['cut to the region on both sides', square, [50, 500], null, [99, 101]],
    // The few points of the area lie in front of the photo's own range.
    ['widened to the points inside, then cut', square, [200, 500], subject, [99.2, 101]],
    ['widened on each side they pass', square, [99.5, 100.5], subject, [99.2, 100.8]],
    ['widened on one side', square, [99.3, 100.5], subject, [99.3, 100.8]],
    // Their padding alone reaching past it does not count.
    ['as it was where only their padding passes it', square, [99.3, 100.7], subject, [99.3, 100.7]],
    // No point of the area to go by: its own depths, on whichever side they lie.
    ['moved to the region in front of it', square, [200, 500], null, [99, 101]],
    ['moved to the region behind it', square, [20, 50], null, [99, 101]],
    ['as it was where the view does not hold the region', away, [90, 110], null, [90, 110]],
  ])('leaves a depth search %s', (_, ring, range, within, expected) => {
    const image = nadir(50, 50)
    const got = regionDepthRange(prism(ring, [-1, 1]), image, image.K, 1000, 800, range, within)
    got.forEach((v, k) => expect(v).toBeCloseTo(expected[k], 9))
  })

  it('searches from the camera on where it stands inside the region', () => {
    const image = photo([50, 50, 100], [50, 50, 500])
    const [near, far] = regionDepthRange(prism(square, [0, 200]), image, image.K, 1000, 800, [1, 500])
    expect(near).toBe(1)
    expect(far).toBeCloseTo(100, 9)
  })

  it('counts a photo of unknown size as seeing the area', () => {
    const image = { ...nadir(900, 900), width: 0, height: 0 }
    expect(sees(image, prism(square, [-1, 1]))).toBe(true)
  })

  it('makes the maps of the seeing photos that are not saved', () => {
    const images = ['a', 'b', 'c', 'd'].map((uuid) => ({ uuid }))
    expect(mapsToMake(images, null, new Set())).toBeNull()
    expect(mapsToMake(images, null, new Set(['b']))).toEqual([0, 2, 3])
    expect(mapsToMake(images, [0, 1, 3], new Set())).toEqual([0, 1, 3])
    expect(mapsToMake(images, [0, 1, 3], new Set(['b']))).toEqual([0, 3])
    expect(atHeight([0, 0, 1], [1, 2, 3], 7)).toEqual([1, 2, 7])
  })
})
