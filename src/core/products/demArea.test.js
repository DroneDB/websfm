import { describe, it, expect } from 'vitest'
import { surveyArea, completeSurface, fillGaps } from './demArea.js'

// The fill of the empty cells of a plane from `at(x, y)` (null = empty).
function filled(width, height, at, options = { step: 1 }) {
  const data = new Float32Array(width * height).fill(NaN),
    target = new Uint8Array(width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const z = at(x, y)
      if (z == null) target[y * width + x] = 1
      else data[y * width + x] = z
    }
  const n = fillGaps(data, target, width, height, options)
  return { n, at: (x, y) => data[y * width + x] }
}

describe('fillGaps', () => {
  it('carries a slope across a gap', () => {
    const r = filled(40, 30, (x, y) => (x >= 15 && x < 25 && y >= 10 && y < 20 ? null : 0.5 * x))
    expect(r.n).toBe(100)
    for (let x = 16; x < 24; x += 3) expect(Math.abs(r.at(x, 15) - 0.5 * x)).toBeLessThan(1)
  })

  it('fills a lake level with its shore, trees on part of it apart', () => {
    // A lake of 3,600 cells with no point, its shore at 10, and trees at 25 along a third.
    const lake = (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80
    const r = filled(100, 100, (x, y) => (lake(x, y) ? null : x >= 80 ? 25 : 10))
    expect(r.n).toBe(3600)
    expect([r.at(50, 50), r.at(78, 50), r.at(21, 21)]).toEqual([10, 10, 10])
  })

  it('leaves a gap on a slope to its rim, not to the lowest of it', () => {
    const r = filled(100, 100, (x, y) => (x >= 20 && x < 80 && y >= 20 && y < 80 ? null : x))
    expect(r.at(70, 50)).toBeGreaterThan(55)
  })
})

// Nadir cameras 100 above a flat site, one every 20 units over 100 × 60, looking down.
function survey() {
  const K = { fx: 1000, fy: 1000, cx: 500, cy: 400 }
  const R = [
    [1, 0, 0],
    [0, -1, 0],
    [0, 0, -1],
  ]
  const cameras = []
  for (let x = 0; x <= 100; x += 20)
    for (let y = 0; y <= 60; y += 20) {
      const C = [x, y, 100]
      cameras.push({ R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K, width: 1000, height: 800 })
    }
  return cameras
}
// A point every half unit over the site, but none in a hole and none past x = 100.
function site() {
  const xyz = []
  for (let x = 0; x <= 100; x += 0.5)
    for (let y = 0; y <= 60; y += 0.5) if (!(x > 40 && x < 60 && y > 20 && y < 40)) xyz.push(x, y, 0)
  return Float64Array.from(xyz)
}
const area = (cameras, views = 2) => {
  const pos = site()
  return surveyArea({
    chunks: [pos],
    count: pos.length / 3,
    core: { minX: 0, minY: 0, maxX: 100, maxY: 60 },
    cameras,
    toSfm: (p) => p,
    views,
  })
}

describe('the surveyed area', () => {
  it('covers the gaps the photos see inside the points, and nothing past their outline', () => {
    const a = area(survey())
    expect([a.covers(50, 30), a.covers(2, 2), a.covers(99, 59)]).toEqual([true, true, true])
    expect([a.covers(115, 30), a.covers(50, 75)]).toEqual([false, false])
  })

  it('needs the number of photos asked for', () => {
    // A corner of the site is seen by 6 of the photos, its middle by 16.
    const a = area(survey(), 7)
    expect([a.covers(2, 2), a.covers(50, 30)]).toEqual([false, true])
  })

  it('is not there for cameras that do not look down on the cloud', () => {
    // The same cameras looking along +y.
    const level = survey().map((c) => ({
      ...c,
      R: [
        [1, 0, 0],
        [0, 0, -1],
        [0, 1, 0],
      ],
    }))
    expect(area(level)).toBeNull()
  })

  it('fills the grid inside it, marks the filled cells unmeasured, and empties the rest', () => {
    const grid = { width: 130, height: 60, gsd: 1, originX: 0, originY: 60 }
    const data = new Float32Array(130 * 60).fill(NaN),
      measured = new Uint8Array(130 * 60)
    for (let row = 0; row < 60; row++)
      for (let col = 0; col < 130; col++) {
        const x = col + 0.5,
          y = 59.5 - row
        // the site, its hole, and a stray point far past the outline
        if ((x <= 100 && !(x > 40 && x < 60 && y > 20 && y < 40)) || (col === 125 && row === 5)) {
          data[row * 130 + col] = 0
          measured[row * 130 + col] = 1
        }
      }
    const done = completeSurface(data, measured, grid, area(survey()))
    const at = (x, y) => (59.5 - y) * 130 + Math.floor(x)
    expect([data[at(50.5, 30.5)], measured[at(50.5, 30.5)]]).toEqual([0, 0])
    expect(data[at(125.5, 54.5)]).toBeNaN()
    expect(done.filled).toBeGreaterThanOrEqual(400)
    expect(done.cut).toBe(1)
  })

  it('fills only inside a Region', () => {
    const grid = { width: 100, height: 60, gsd: 1, originX: 0, originY: 60 }
    const data = new Float32Array(100 * 60)
    const at = (x, y) => Math.floor(59.5 - y) * 100 + Math.floor(x)
    for (const [x, y] of [
      [45, 30],
      [55, 30],
    ])
      data[at(x, y)] = NaN
    const measured = new Uint8Array(100 * 60).fill(1)
    completeSurface(data, measured, grid, area(survey()), { inRegion: (P) => P[0] < 50, toSfm: (p) => p })
    expect([data[at(45, 30)], Number.isNaN(data[at(55, 30)])]).toEqual([0, true])
  })
})
