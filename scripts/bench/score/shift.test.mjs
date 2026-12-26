import { describe, expect, it } from 'vitest'
import { undistortPixel } from '../../../src/core/sfm/distortion.js'
import { scoreDem } from './dem.mjs'
import { leftOutScore } from './leftout.mjs'
import { orthoShift } from './ortho-shift.mjs'
import { GRID, exportedCamera, rasterOf, waves } from './lib/testScenes.mjs'

const tex = [waves(1, 0.6, 3), waves(2, 0.6, 3), waves(3, 0.6, 3)]
const colour = tex.map((f) => (E, N) => 128 + 50 * f(E, N))
const terrain = waves(4, 1.5, 6)
const height = (E, N) => 100 + 2 * terrain(E, N)
// The content moved `east` and `north` cells.
const moved = (f, east, north) => (E, N) => f(E - east * GRID.cell, N - north * GRID.cell)
const options = { size: 32, search: 6, blocks: 60 }
const wide = { width: 384, height: 320 }

// A plane seen by cameras near 60 m, with a lens; the photo of one is rendered from the
// texture, and the reference run's frame is a turned, scaled and moved copy of the run's.
const ground = (E, N) => 2 + 0.04 * E - 0.03 * N
const lens = {
  width: 480,
  height: 360,
  fx: 600,
  fy: 600,
  cx: 240,
  cy: 178,
  k1: -0.08,
  k2: 0.01,
  k3: 0,
  p1: 0.001,
  p2: 0,
}
const down = (tilt) => [
  [Math.cos(tilt), 0, Math.sin(tilt)],
  [0, -1, 0],
  [Math.sin(tilt), 0, -Math.cos(tilt)],
]
const camera = (C, tilt) => {
  const R = down(tilt)
  return { C, ...exportedCamera({ R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }, lens) }
}
const cameras = new Map([
  ['left', camera([17, -15, 62], 0.05)],
  ['a', camera([5, -5, 60], 0.02)],
  ['b', camera([28, -8, 61], -0.03)],
  ['c', camera([9, -27, 59], 0)],
  ['d', camera([30, -30, 63], 0.04)],
  // Low over the eastern edge: it sees a few blocks there only.
  ['east', camera([36, -16, 24], 0)],
])

function photoOf({ R, C }) {
  const data = Buffer.alloc(3 * lens.width * lens.height)
  for (let v = 0; v < lens.height; v++)
    for (let u = 0; u < lens.width; u++) {
      const p = undistortPixel(u, v, lens, lens)
      const ray = [(p.x - lens.cx) / lens.fx, (p.y - lens.cy) / lens.fy, 1]
      const d = [0, 1, 2].map((k) => R[0][k] * ray[0] + R[1][k] * ray[1] + R[2][k] * ray[2])
      const t = (ground(C[0], C[1]) - C[2]) / (d[2] - 0.04 * d[0] + 0.03 * d[1])
      colour.forEach((f, b) => (data[3 * (v * lens.width + u) + b] = Math.round(f(C[0] + t * d[0], C[1] + t * d[1]))))
    }
  return { width: lens.width, height: lens.height, data }
}

function referenceRun() {
  const turn = 0.6,
    scale = 2.5,
    shift = [40, -3, 7]
  const Q = [
    [Math.cos(turn), -Math.sin(turn), 0],
    [Math.sin(turn), Math.cos(turn), 0],
    [0, 0, 1],
  ]
  const apply = (p) => [0, 1, 2].map((i) => scale * (Q[i][0] * p[0] + Q[i][1] * p[1] + Q[i][2] * p[2]) + shift[i])
  return new Map(
    [...cameras].map(([name, c]) => {
      const R = c.R.map((r) => [0, 1, 2].map((j) => r[0] * Q[j][0] + r[1] * Q[j][1] + r[2] * Q[j][2]))
      const C = apply(c.C)
      return [name, { ...c, R, C, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }]
    }),
  )
}

const frame = {
  crs: GRID.crs,
  toCrs: ([x, y, z]) => [x + GRID.x0, y + GRID.y0, z],
  toModel: ([e, n, z]) => [e - GRID.x0, n - GRID.y0, z],
}

// A run without the photos `left`, with the products given (the true ones by default).
const runWithout = (left, { dem = rasterOf([ground], wide), ortho = rasterOf(colour, wide) } = {}) => ({
  cameras: new Map([...cameras].filter(([name]) => !left.includes(name))),
  frame,
  dem,
  ortho,
})
const leftOut = (runs, { left = ['left'], ...more } = {}) =>
  leftOutScore({
    runs,
    reference: { cameras: referenceRun() },
    leftOut: left,
    cell: GRID.cell,
    loadPhoto: async (name) => photoOf(cameras.get(name)),
    size: 32,
    search: 6,
    blocks: 30,
    ...more,
  })

const SCORERS = {
  'ortho-shift': async (east, north) => {
    const out = await orthoShift(rasterOf(colour), { A: rasterOf(colour.map((f) => moved(f, east, north))) }, options)
    return out.results.A
  },
  // The test raster on a grid of its own, a part of a cell off the reference's.
  'ortho-shift, another grid': async (east, north) => {
    const test = rasterOf(
      colour.map((f) => moved(f, east, north)),
      { dx: 0.37, dy: -0.21 },
    )
    return (await orthoShift(rasterOf(colour), { A: test }, options)).results.A
  },
  'dem': async (east, north) => {
    const truth = rasterOf([height])
    const out = await scoreDem(truth, { A: rasterOf([moved(height, east, north)]) }, { shift: options })
    return out.results.A.shift
  },
  'left-out': async (east, north) => {
    // The prediction shows the truth, so the orthophoto's error is read with the other sign.
    const ortho = rasterOf(
      colour.map((f) => moved(f, -east, -north)),
      wide,
    )
    const out = (await leftOut({ A: runWithout(['left'], { ortho }) })).results.A
    expect(out.colour.p95).toBeLessThan(east || north ? 40 : 1)
    expect(out.photos[0].refined.p50).toBeLessThan(0.1)
    expect(out.shift.metres.p50).toBeCloseTo(GRID.cell * out.shift.cells.p50, 9)
    return out.shift.cells
  },
}

describe.each(Object.entries(SCORERS))('%s', (_, score) => {
  it.each([
    ['truth against truth', 0, 0],
    ['half a cell east', 0.5, 0],
    ['1.3 cells east, 0.7 south', 1.3, -0.7],
  ])('%s', async (_, east, north) => {
    const s = await score(east, north)
    const length = Math.hypot(east, north)
    const tolerance = length ? 0.1 : 0.02
    expect(Math.abs(s.p50 - length)).toBeLessThan(tolerance)
    expect(Math.abs(s.p95 - length)).toBeLessThan(length ? 0.1 : 0.05)
    expect(Math.abs(s.medianEast - east)).toBeLessThan(tolerance)
    expect(Math.abs(s.medianNorth - north)).toBeLessThan(tolerance)
  })
})

describe('two orthophotos on one reference', () => {
  const reference = rasterOf(colour)
  const score = (tests, more) => orthoShift(reference, tests, { ...options, blocks: 200, ...more })

  it('are tried on every block, each with its own share and its own failures', async () => {
    // B has the western half only.
    const out = await score({ A: rasterOf(colour), B: rasterOf(colour, { hole: (c) => c >= 160 }) })
    const { A, B } = out.results
    expect([A.matchedPct, A.coveragePct]).toEqual([100, 100])
    expect(B.coveragePct).toBeCloseTo(50, 5)
    expect(B.matchedPct).toBeLessThan(55)
    expect(B.used + B.rejected.noData).toBe(A.used)
    expect(out.blocks.common).toBe(B.used)
    expect(out.comparable).toBe(false)
    expect(out.reason).toMatch(/coveragePct.*matchedPct/)
  })

  it('counts the blocks that lie further off than the search', async () => {
    // Its eastern half lies 12 cells off, the search ends at 6.
    const torn = colour.map((f) => (E, N) => f(E < 16 ? E : E - 1.2, N))
    const { results, comparable } = await score({ A: rasterOf(colour), B: rasterOf(torn) })
    const { used, matchedPct, rejected } = results.B
    expect(rejected.atLimit + rejected.weak).toBeGreaterThan(0.3 * results.A.used)
    expect(used + rejected.atLimit + rejected.weak + rejected.noData).toBe(results.A.used)
    expect(matchedPct).toBeLessThan(70)
    expect(comparable).toBe(false)
  })

  it('of the same extent are one comparison', async () => {
    const out = await score({ A: rasterOf(colour), B: rasterOf(colour.map((f) => moved(f, 1, 0))) })
    expect(out.comparable).toBe(true)
  })
})

describe('left-out photos of two runs', () => {
  const contrast = (by) =>
    rasterOf(
      colour.map((f) => (E, N) => 128 + by * (moved(f, 0.5, 0)(E, N) - 128)),
      wide,
    )

  it('are in the photo’s own values: half the contrast is not a smaller difference', async () => {
    const { results } = await leftOut({
      A: runWithout(['left'], { ortho: contrast(1) }),
      B: runWithout(['left'], { ortho: contrast(0.5) }),
    })
    expect(results.A.colour.p50).toBeGreaterThan(2)
    expect(results.B.colour.p50 / results.A.colour.p50).toBeCloseTo(1, 2)
    expect(results.B.colour.gain.min[0] / results.A.colour.gain.min[0]).toBeCloseTo(2, 2)
  })

  it('are measured on one grid, whatever the cells of each orthophoto', async () => {
    // B's orthophoto has cells twice as large and lies one reference cell east.
    const coarse = (f) => (E, N) => moved(f, -1, 0)(2 * E, 2 * N)
    const half = rasterOf(colour.map(coarse), { width: 192, height: 160 })
    const B = runWithout(['left'], { ortho: { ...half, dx: 0.2, dy: 0.2 } })
    const out = await leftOut({ A: runWithout(['left']), B })
    expect(out.results.A.shift.cells.p50).toBeLessThan(0.05)
    expect(out.results.B.shift.cells.p50).toBeCloseTo(1, 1)
    expect(out.results.B.shift.metres.p50).toBeCloseTo(0.1, 2)
    // Alone, each run reads the same as beside the other.
    const alone = await leftOut({ B })
    expect(alone.results.B.shift.metres.p50).toBeCloseTo(0.1, 2)
    expect(alone.comparable).toBeUndefined()
  })

  it('lists a photo that drops out of one run, which lowers its share only', async () => {
    const left = ['left', 'east']
    // B has no orthophoto in the east.
    const ortho = rasterOf(colour, { ...wide, hole: (c) => c >= 270 })
    const out = await leftOut({ A: runWithout(left), B: runWithout(left, { ortho }) }, { left, blocks: 60 })
    expect(out.results.A.dropped).toEqual([])
    expect(out.results.B.dropped).toEqual(['east'])
    expect(out.photosCompared).toBe(1)
    const [A, B] = ['A', 'B'].map((n) => out.results[n])
    expect(A.matchedPct).toBeGreaterThan(95)
    expect(B.matchedPct).toBeCloseTo(B.photos.find((p) => p.name === 'left').matchedPct / 2, 9)
    expect(out.comparable).toBe(false)
  })

  it('leaves out and counts the ground that the DEM hides', async () => {
    // A wall 6 m high along the middle: the ground east of it is behind it for a camera in the west.
    const wall = (E) => E > 24 && E < 24.6
    const walled = (E, N) => ground(E, N) + (wall(E) ? 6 : 0)
    const dem = rasterOf([walled], wide)
    const out = await leftOut({ A: runWithout(['left']), B: runWithout(['left'], { dem }) }, { blocks: 200 })
    expect(out.results.A.hiddenPct).toBe(0)
    expect(out.results.B.hiddenPct).toBeGreaterThan(1)
    expect(out.results.B.photos[0].blocks.used).toBeGreaterThan(3)
  })
})

describe('dem heights', () => {
  const truth = rasterOf([height])
  const raised = (by, hole) => rasterOf([(E, N) => height(E, N) + by], { hole })

  it.each([
    ['truth against truth', 0],
    ['a constant offset', 0.25],
    ['a negative offset', -30],
  ])('%s', async (_, by) => {
    const { results } = await scoreDem(truth, { A: raised(by) }, { shift: options })
    expect(results.A.coveragePct).toBe(100)
    expect(results.A.median).toBeCloseTo(by, 2)
    expect(results.A.rmse).toBeCloseTo(Math.abs(by), 3)
    expect(results.A.nmad).toBeLessThan(1e-4)
  })

  it('compares two DEMs on the cells both hold, each with its own coverage', async () => {
    const out = await scoreDem(
      truth,
      { A: raised(0.1, (c) => c < 80), B: raised(0.2, (_, r) => r < 160) },
      { shift: options },
    )
    expect(out.results.A.coveragePct).toBeCloseTo(75, 1)
    expect(out.results.B.coveragePct).toBeCloseTo(50, 1)
    expect(out.commonCells).toBe(240 * 160)
    expect(out.results.B.median).toBeCloseTo(0.2, 3)
  })
})

describe('refusals', () => {
  const ortho = rasterOf(colour)
  const empty = rasterOf(colour, { hole: () => true })
  const elsewhere = rasterOf(colour, { dx: 5000 })
  const flat = rasterOf([() => 7, () => 7, () => 7])
  it.each([
    ['ortho-shift with no overlap', () => orthoShift(ortho, { A: elsewhere }, options), /no overlap/],
    ['ortho-shift with no data', () => orthoShift(ortho, { A: empty }, options), /noData/],
    ['ortho-shift with no texture', () => orthoShift(flat, { A: flat }, options), /flat/],
    ['dem with no overlap', () => scoreDem(ortho, { A: elsewhere }), /no overlap/],
    ['dem with an empty truth', () => scoreDem(empty, { A: ortho }), /holds no data/],
    [
      'left-out with too few common cameras',
      () => leftOut({ A: { ...runWithout(['left']), cameras: new Map([['a', cameras.get('a')]]) } }),
      /only 1 cameras/,
    ],
    ['left-out of a photo the run used', () => leftOut({ A: runWithout([]) }), /was not left out/],
  ])('%s', async (_, run, message) => {
    await expect(run()).rejects.toThrow(message)
  })
})
