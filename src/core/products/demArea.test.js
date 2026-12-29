import { describe, it, expect } from 'vitest'
import { surveyArea, completeSurface } from './demArea.js'
import { demAreaBytes, fillArea } from './dem.js'

// The surveyed area's fill of a plane from `at(x, y)` (null = empty), at cells of 1;
// `covers(x)` bounds the area.
function filled(width, height, at, covers = () => true) {
  const data = new Float32Array(width * height).fill(NaN),
    measured = new Uint8Array(width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const z = at(x, y)
      if (z == null) continue
      data[y * width + x] = z
      measured[y * width + x] = 1
    }
  const grid = { width, height, gsd: 1, originX: 0, originY: height }
  const { filled: n } = completeSurface(data, measured, grid, { covers, holds: covers })
  return { n, at: (x, y) => data[y * width + x] }
}

// A square gap of 60 cells a side.
const gap60 = (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80

describe("the surveyed area's fill", () => {
  it('carries a slope across a gap', () => {
    const r = filled(40, 30, (x, y) => (x >= 15 && x < 25 && y >= 10 && y < 20 ? null : 0.5 * x))
    expect(r.n).toBe(100)
    for (let x = 16; x < 24; x += 3) expect(Math.abs(r.at(x, 15) - 0.5 * x)).toBeLessThan(1)
  })

  it('leaves a gap on a slope to its rim, not to the lowest of it', () => {
    const r = filled(100, 100, (x, y) => (gap60(x, y) ? null : x))
    expect(r.at(70, 50)).toBeGreaterThan(55)
    expect(Math.abs(r.at(79, 50) - 79)).toBeLessThan(3)
  })

  it('cuts no trench across a slope from a tree on its rim', () => {
    const tree = (x, y) => x >= 80 && x < 85 && y >= 48 && y < 53
    const r = filled(100, 100, (x, y) => (gap60(x, y) ? null : tree(x, y) ? x + 40 : x))
    for (const x of [30, 50, 70]) expect(Math.abs(r.at(x, 50) - x), `x ${x}`).toBeLessThan(2)
  })

  it('carries a rough slope across a gap', () => {
    // A slope of 35° with stones of 3.5 cells.
    const slope = (x, y) => 0.7 * x + 3.5 * (((x >> 2) + (y >> 2)) & 1)
    const r = filled(100, 100, (x, y) => (gap60(x, y) ? null : slope(x, y)))
    for (const x of [30, 50, 70, 79]) expect(Math.abs(r.at(x, 50) - 0.7 * x - 1.75), `x ${x}`).toBeLessThan(4)
  })

  // A cone 21 high with a flank of 35°, a disc of 12 cells missing on it; smooth, and with
  // a roughness of 3.5 cells. No fill from the rim alone follows a cone's curve: a
  // harmonic one already misses 2.6 % of the missing part.
  it.each([
    ['smooth', 0, 3],
    ['rough', 3.5, 5],
  ])('keeps the volume of a %s stockpile with a gap on its flank', (_, rough, most) => {
    const cone = (x, y) =>
      Math.max(0, 21 - 0.7 * Math.hypot(x - 40, y - 40)) + rough * ((((x >> 2) + (y >> 2)) & 1) - 0.5)
    const gap = (x, y) => Math.hypot(x - 55, y - 40) < 6
    const r = filled(80, 80, (x, y) => (gap(x, y) ? null : cone(x, y)))
    let missing = 0,
      part = 0
    for (let y = 0; y < 80; y++)
      for (let x = 0; x < 80; x++)
        if (gap(x, y)) {
          missing += cone(x, y) - r.at(x, y)
          part += cone(x, y)
        }
    expect((100 * Math.abs(missing)) / part).toBeLessThan(most)
  })

  it('fills a lake level with its shore, trees on part of it apart', () => {
    // A lake of 3,600 cells with no point, its shore at 10, and trees at 25 along a third.
    const lake = (x, y) => x >= 20 && x < 80 && y >= 20 && y < 80
    const r = filled(100, 100, (x, y) => (lake(x, y) ? null : x >= 80 ? 25 : 10))
    expect(r.n).toBe(3600)
    for (const z of [r.at(50, 50), r.at(75, 50), r.at(21, 21)]) expect(z).toBeCloseTo(10, 0)
  })

  it.each([
    ['a hole in a roof', (x, y) => x >= 15 && x < 25 && y >= 15 && y < 25, () => false, 20],
    ['a gap between a block and the ground', (x) => x >= 15 && x < 25, (x) => x >= 25, 0],
  ])('fills %s without a height between its sides', (_, gap, ground, level) => {
    const at = (x, y) => (gap(x, y) ? null : ground(x, y) ? 0 : 20)
    const r = filled(40, 40, at)
    expect([r.at(17, 17), r.at(20, 20), r.at(22, 22)]).toEqual([level, level, level])
  })

  it('takes no height of one tall side across a strip of 40 cells', () => {
    const r = filled(80, 60, (x) => (x >= 20 && x < 60 ? null : x < 20 ? 20 : 0))
    expect([r.at(30, 30), r.at(40, 30), r.at(50, 30)]).toEqual([0, 0, 0])
  })

  it('draws no fin of a block to the border where few directions find a height', () => {
    // Ground west of x = 50 with a block 100 high beside it, the area to x = 70: a gap too
    // small for the level rule.
    const block = (x, y) => x >= 45 && x < 50 && y >= 18 && y < 23
    const at = (x, y) => (x >= 50 ? null : block(x, y) ? 100 : 0)
    const r = filled(100, 40, at, (x) => x < 70)
    expect([r.at(60, 20), r.at(69, 20), r.at(55, 35)]).toEqual([0, 0, 0])
  })
})

// The bytes of every typed array made while `work` runs: never less than what it holds
// at once.
function allocated(work) {
  const kinds = ['Uint8Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array']
  const real = kinds.map((kind) => globalThis[kind])
  let bytes = 0
  kinds.forEach((kind, k) => {
    globalThis[kind] = class extends real[k] {
      constructor(...args) {
        super(...args)
        if (!(args[0] instanceof ArrayBuffer)) bytes += this.byteLength
      }
    }
  })
  try {
    work()
  } finally {
    kinds.forEach((kind, k) => (globalThis[kind] = real[k]))
  }
  return bytes
}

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

  it('keeps every measured cell of the dense core, however few of it the photos see', () => {
    // Every line flown one way, over the western half: the photos see some 55 % of the site.
    const oneWay = []
    for (let x = 5; x <= 45; x += 10)
      for (let y = 5; y <= 55; y += 10) {
        const { R, K } = survey()[0],
          C = [x, y, 40]
        oneWay.push({ R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K, width: 1000, height: 800 })
      }
    const a = area(oneWay)
    expect([a.covers(20, 10), a.covers(90, 10)]).toEqual([true, false])
    const grid = { width: 100, height: 60, gsd: 1, originX: 0, originY: 60 }
    const data = new Float32Array(100 * 60),
      measured = new Uint8Array(100 * 60).fill(1)
    const done = completeSurface(data, measured, grid, a)
    expect([done.cut, data.some(Number.isNaN), measured.includes(0)]).toEqual([0, false, false])
    expect(a.bounds.maxX).toBeGreaterThanOrEqual(100)
  })

  it.each([
    ['empties a small lone island outside', 3, 9],
    ['keeps a large part outside', 25, 0],
  ])('%s the area and the dense core', (_, side, cut) => {
    // The site, and a square of side `side` measured well past it, marked as a DEM's
    // support plane marks its measured cells.
    const grid = { width: 160, height: 60, gsd: 1, originX: 0, originY: 60 }
    const data = new Float32Array(160 * 60).fill(NaN),
      measured = new Uint8Array(160 * 60)
    for (let row = 0; row < 60; row++)
      for (let col = 0; col < 160; col++)
        if (col < 100 || (col >= 125 && col < 125 + side && row >= 5 && row < 5 + side)) {
          data[row * 160 + col] = 0
          measured[row * 160 + col] = 255
        }
    expect(completeSurface(data, measured, grid, area(survey())).cut).toBe(cut)
  })

  it('empties a lone clump in an empty corner of a site that lies askew', () => {
    // A strip along the diagonal of its box, photographed from above it.
    const pos = []
    for (let x = 0; x <= 100; x += 0.25)
      for (let y = Math.max(0, x - 8); y <= Math.min(100, x + 8); y += 0.25) pos.push(x, y, 0)
    pos.push(86.5, 15.5, 0)
    const { R, K } = survey()[0]
    const cameras = Array.from({ length: 11 }, (_, i) => {
      const C = [10 * i, 10 * i, 60]
      return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K, width: 1000, height: 800 }
    })
    const a = surveyArea({
      chunks: [Float64Array.from(pos)],
      count: pos.length / 3,
      core: { minX: 0, minY: 0, maxX: 100, maxY: 100 },
      cameras,
      toSfm: (p) => p,
      views: 2,
      side: 40,
    })
    const grid = { width: 100, height: 100, gsd: 1, originX: 0, originY: 100 }
    const data = new Float32Array(100 * 100).fill(NaN),
      measured = new Uint8Array(100 * 100)
    for (let row = 0; row < 100; row++)
      for (let col = 0; col < 100; col++) {
        const x = col + 0.5,
          y = 99.5 - row
        const clump = row === 84 && col >= 85 && col <= 87
        if (Math.abs(y - x) <= 8 || clump) measured[row * 100 + col] = 1
        if (measured[row * 100 + col]) data[row * 100 + col] = 0
      }
    const done = completeSurface(data, measured, grid, a)
    expect([done.cut, data[84 * 100 + 86]]).toEqual([3, NaN])
  })

  it('holds no more while it fills than it is planned for', () => {
    // Four cells in five empty, and one gap large enough to be looked at for a level.
    const width = 400,
      height = 400,
      cells = width * height
    const data = new Float32Array(cells).fill(NaN),
      measured = new Uint8Array(cells)
    let empty = 0
    for (let i = 0; i < cells; i++) {
      const gap = i % width < 100 && i < 100 * width
      if (!gap && i % 5 === 0) {
        data[i] = i % width // a slope: no gap of it is level
        measured[i] = 1
      } else empty++
    }
    const everywhere = { covers: () => true, holds: () => true }
    const grid = { width, height, gsd: 1, originX: 0, originY: height }
    const bytes = allocated(() => completeSurface(data, measured, grid, everywhere))
    expect(data.some(Number.isNaN)).toBe(false)
    // The bytes of the rows the fill sweeps with are a few per column.
    expect(bytes).toBeLessThanOrEqual(demAreaBytes(cells, empty) + 200 * width)
  })

  it('keeps a thin tail of the site with cells missing all over it', () => {
    // The site west of x = 100, and a tail east of it sampled in every other cell, past
    // the area.
    const grid = { width: 160, height: 60, gsd: 1, originX: 0, originY: 60 }
    const data = new Float32Array(160 * 60).fill(NaN),
      measured = new Uint8Array(160 * 60)
    for (let y = 0; y < 60; y++)
      for (let x = 0; x < 160; x++)
        if (x < 100 || (y >= 28 && y < 31 && (x + y) % 2)) {
          data[y * 160 + x] = 0
          measured[y * 160 + x] = 1
        }
    const site = { covers: (x) => x < 100, holds: (x) => x < 100 }
    expect(completeSurface(data, measured, grid, site).cut).toBe(0)
    expect(Number.isNaN(data[29 * 160 + 140])).toBe(false)
  })

  it('bounds the radius fill past the area by a Region too, and counts it apart', () => {
    const grid = { width: 70, height: 20, gsd: 1, originX: 0, originY: 20 }
    const data = new Float32Array(70 * 20).fill(NaN),
      measured = new Uint8Array(70 * 20)
    for (let y = 0; y < 20; y++)
      for (let x = 0; x < 50; x++) {
        data[y * 70 + x] = 0
        measured[y * 70 + x] = 1
      }
    const site = { covers: (x) => x < 50, holds: (x) => x < 50 }
    const region = { inRegion: (P) => P[0] < 55, toSfm: (p) => p }
    const done = fillArea(data, measured, grid, site, { fillRadius: 8, ...region })
    const row = Array.from(data.subarray(10 * 70 + 52, 10 * 70 + 57), (z) => Number.isFinite(z))
    expect([done.filled, done.nearby > 0, row]).toEqual([0, true, [true, true, true, false, false]])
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
