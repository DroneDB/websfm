import { describe, expect, it } from 'vitest'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { undistortPixel } from '../../../src/core/sfm/distortion.js'
import { readoutFraction } from '../../../src/core/sfm/geometry.js'
import { scoreDem } from './dem.mjs'
import { leftOutScore } from './leftout.mjs'
import { orthoShift } from './ortho-shift.mjs'
import { blockMargin, comparison, matchBlock } from './lib/blockShift.mjs'
import { cameraOfReference, photoPixel, pointAt } from './lib/camera.mjs'
import { lensOf } from './lib/inputs.mjs'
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
const camera = (C, tilt, rs = null) => {
  const R = down(tilt)
  return { C, rs, ...exportedCamera({ R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }, lens) }
}
const cameras = new Map([
  ['left', camera([17, -15, 62], 0.05)],
  ['a', camera([5, -5, 60], 0.02)],
  ['b', camera([28, -8, 61], -0.03)],
  ['c', camera([9, -27, 59], 0)],
  ['d', camera([30, -30, 63], 0.04)],
  // Low over the eastern edge: it sees a few blocks there only.
  ['east', camera([36, -16, 24], 0)],
  // Lower still: one block fits in it.
  ['low', camera([36.8, -17.6, 14], 0)],
  // Seen from the west at 5 to 40 degrees: 30 degrees fall in the middle of the ground.
  ['slanted', camera([0, -16, 50], 0.4)],
  // From the west at 43 degrees.
  ['oblique', camera([-30, -16, 50], 0.75)],
  // Its shutter rolls while it moves: 3 m on the ground, 30 pixels, from the first row to the last.
  ['rolling', camera([17, -15, 62], 0.05, { v: [8, 6, 0], h: lens.height, tau: 0.3 })],
])

// The photo of the ground, or of `surface`, which lies up to `above` metres over it.
function photoOf({ R, C, rs }, surface = ground, above = 0) {
  const data = Buffer.alloc(3 * lens.width * lens.height)
  for (let v = 0; v < lens.height; v++)
    for (let u = 0; u < lens.width; u++) {
      const p = undistortPixel(u, v, lens, lens)
      const ray = [(p.x - lens.cx) / lens.fx, (p.y - lens.cy) / lens.fy, 1]
      const d = [0, 1, 2].map((k) => R[0][k] * ray[0] + R[1][k] * ray[1] + R[2][k] * ray[2])
      const time = rs ? rs.tau * readoutFraction(rs, u, v) : 0
      const from = rs ? C.map((c, i) => c + time * rs.v[i]) : C
      const down = d[2] - 0.04 * d[0] + 0.03 * d[1]
      const reach = (height) => (ground(from[0], from[1]) + height - from[2]) / down
      // Down the ray from the greatest height to the first point under the surface.
      let t = reach(above)
      const end = reach(0)
      while (t < end && from[2] + t * d[2] > surface(from[0] + t * d[0], from[1] + t * d[1])) t += 0.02
      t = Math.min(t, end)
      const [E, N] = [from[0] + t * d[0], from[1] + t * d[1]]
      colour.forEach((f, b) => (data[3 * (v * lens.width + u) + b] = Math.round(f(E, N))))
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
  const origin = apply([0, 0, 0])
  const velocity = (v) => apply(v).map((a, i) => a - origin[i])
  return new Map(
    [...cameras].map(([name, c]) => {
      const rs = c.rs && { ...c.rs, v: velocity(c.rs.v) }
      const R = c.R.map((r) => [0, 1, 2].map((j) => r[0] * Q[j][0] + r[1] * Q[j][1] + r[2] * Q[j][2]))
      const C = apply(c.C)
      return [name, { ...c, rs, R, C, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }]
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
    const out = (await leftOut({ A: runWithout(['left'], { ortho }) })).results.A.steep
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
    expect(out.reason).toMatch(/coveragePct.*by A alone and 0 by B alone/)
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
    const [A, B] = [results.A.steep, results.B.steep]
    expect(A.colour.p50).toBeGreaterThan(2)
    expect(B.colour.p50 / A.colour.p50).toBeCloseTo(1, 2)
    expect(B.colour.gain.min[0] / A.colour.gain.min[0]).toBeCloseTo(2, 2)
  })

  it('are measured on one grid, whatever the cells of each orthophoto', async () => {
    // B's orthophoto has cells twice as large and lies one reference cell east.
    const coarse = (f) => (E, N) => moved(f, -1, 0)(2 * E, 2 * N)
    const half = rasterOf(colour.map(coarse), { width: 192, height: 160 })
    const B = runWithout(['left'], { ortho: { ...half, dx: 0.2, dy: 0.2 } })
    const out = await leftOut({ A: runWithout(['left']), B })
    expect(out.results.A.steep.shift.cells.p50).toBeLessThan(0.05)
    expect(out.results.B.steep.shift.cells.p50).toBeCloseTo(1, 1)
    expect(out.results.B.steep.shift.metres.p50).toBeCloseTo(0.1, 2)
    // Alone, each run reads the same as beside the other.
    const alone = await leftOut({ B })
    expect(alone.results.B.steep.shift.metres.p50).toBeCloseTo(0.1, 2)
    expect(alone.comparable).toBeUndefined()
  })

  it('lists a photo that drops out of one run, which lowers its share only', async () => {
    const left = ['left', 'east']
    // B has no orthophoto in the east.
    const ortho = rasterOf(colour, { ...wide, hole: (c) => c >= 270 })
    const out = await leftOut({ A: runWithout(left), B: runWithout(left, { ortho }) }, { left, blocks: 60 })
    const [A, B] = ['A', 'B'].map((n) => out.results[n].steep)
    expect(A.dropped).toEqual([])
    expect(B.dropped).toEqual(['east'])
    expect(A.photosCompared).toBe(1)
    expect(A.matchedPct).toBeGreaterThan(95)
    expect(B.matchedPct).toBeCloseTo(B.photos.find((p) => p.name === 'left').matchedPct / 2, 9)
    expect(out.comparable).toBe(false)
  })

  it('lists a photo with too few blocks for each group, and counts it when it has them in none', async () => {
    const left = ['left', 'low']
    const { steep, oblique } = (await leftOut({ A: runWithout(left) }, { left })).results.A
    expect(steep.tooFewBlocks).toEqual(['low'])
    expect(steep.dropped).toEqual(['low'])
    expect(steep.matchedPct).toBeCloseTo(steep.photos.find((p) => p.name === 'left').matchedPct / 2, 9)
    expect(oblique.tooFewBlocks).toEqual(left)
    expect(oblique.dropped).toEqual(['low'])
  })

  it('leave out of both what one leaves out: spikes in a DEM take no error away', async () => {
    // Cells of 5 cm, one in a hundred raised by half a metre; the orthophoto is off by a part
    // of a cell that changes from place to place, so leaving out cells would change the figures.
    const fine = { width: 768, height: 640 }
    const small = (f) => (E, N) => f(E / 2, N / 2)
    const spike = (c, r) => (c % 10 === 3 && r % 10 === 7 ? 0.5 : 0)
    const raster = (bands) => ({ ...rasterOf(bands.map(small), fine), dx: 0.05, dy: 0.05 })
    const wavy = colour.map((f) => (E, N) => f(E + 0.06 * terrain(E / 3, N / 3), N))
    const spiked = (E, N) => ground(E, N) + spike(Math.floor(E / 0.05), Math.floor(-N / 0.05))
    const run = (dem) => runWithout(['left'], { dem: raster([dem]), ortho: raster(wavy) })
    const out = await leftOut({ A: run(ground), B: run(spiked) }, { cell: 0.05, blocks: 60 })
    const [A, B] = ['A', 'B'].map((n) => out.results[n].steep)
    expect(A.shift.cells.p95).toBeGreaterThan(0.5)
    expect(B.shift).toEqual(A.shift)
    expect(B.colour).toEqual(A.colour)
    expect(A.keptPct).toBe(100)
    expect(B.keptPct).toBeLessThan(97)
    expect([out.comparable, out.smaller]).toEqual([false, 'B'])
    expect(out.reason).toMatch(/keptPct is 100.00 for A/)
  })

  it('do not gain by a smoother DEM, which leaves out less', async () => {
    // Blocks 1 m high; B's DEM is their mean over 1.5 m.
    const box = (E, N) => (((E % 6) + 6) % 6 < 1.5 && ((N % 6) + 6) % 6 < 1.5 ? 1 : 0)
    const surface = (E, N) => ground(E, N) + box(E, N)
    const steps = Array.from({ length: 15 }, (_, i) => (i - 7) / 10)
    const smooth = (E, N) =>
      ground(E, N) + steps.reduce((s, i) => s + steps.reduce((t, j) => t + box(E + i, N + j), 0), 0) / 225
    const run = (dem) => runWithout(['left'], { dem: rasterOf([dem], wide) })
    const photo = async (name) => photoOf(cameras.get(name), surface, 1)
    const out = await leftOut({ A: run(surface), B: run(smooth) }, { blocks: 200, loadPhoto: photo })
    const [A, B] = ['A', 'B'].map((n) => out.results[n].steep)
    expect(B.keptPct).toBeGreaterThan(A.keptPct + 0.5)
    expect([out.comparable, out.smaller]).toEqual([false, 'A'])
    expect(B.shift.cells.p95).toBeGreaterThan(A.shift.cells.p95)
    expect(B.colour.p95).toBeGreaterThan(A.colour.p95)
  })

  it('read the same whichever is called A', async () => {
    // One DEM is 1 m too high, so that some blocks are steep in it and oblique in the other.
    const left = ['slanted']
    const X = runWithout(left)
    const Y = runWithout(left, {
      dem: rasterOf([(E, N) => ground(E, N) + 1], { ...wide, hole: (c, r) => c < 120 && r < 200 }),
    })
    const [one, other] = [
      await leftOut({ A: X, B: Y }, { left, blocks: 200, search: 12 }),
      await leftOut({ A: Y, B: X }, { left, blocks: 200, search: 12 }),
    ]
    expect(one.results.A.steep.commonBlocks).toBeGreaterThan(3)
    expect(one.results.A.oblique.commonBlocks).toBeGreaterThan(3)
    expect(other.results.B).toEqual(one.results.A)
    expect(other.results.A).toEqual(one.results.B)
    expect([one.comparable, one.smaller, other.comparable, other.smaller]).toEqual([false, 'B', false, 'A'])
  })

  it('charge a block to the run that leaves too much of it out', async () => {
    // B has no height in the east: A still answers for the blocks there.
    const B = runWithout(['left'], { dem: rasterOf([ground], { ...wide, hole: (c) => c >= 270 }) })
    const out = await leftOut({ A: runWithout(['left']), B }, { blocks: 200 })
    const [a, b] = ['A', 'B'].map((n) => out.results[n].steep)
    expect(a.matchedPct).toBeGreaterThan(95)
    expect(b.matchedPct).toBeLessThan(85)
    expect(a.commonBlocks).toBe(b.photos[0].blocks.used)
    expect(out.reason).toMatch(/keptPct.*by A alone and 0 by B alone/)
  })

  it('leaves out and counts the ground that a wall hides, and is not moved by it', async () => {
    // A wall 6 m high along the middle: the ground east of it is behind it for a camera in the west.
    const wall = (E) => E > 24 && E < 26
    const walled = (E, N) => ground(E, N) + (wall(E) ? 6 : 0)
    const run = (left) => runWithout(left, { dem: rasterOf([walled], wide) })
    const photo = async (name) => photoOf(cameras.get(name), walled, 6)
    const steep = (await leftOut({ A: run(['left']) }, { blocks: 200, loadPhoto: photo })).results.A.steep
    expect(steep.hiddenPct).toBeGreaterThan(1)
    expect(steep.besideStepPct).toBeGreaterThan(0.5)
    expect(steep.matchedPct).toBeGreaterThan(80)
    expect(steep.shift.cells.p95).toBeLessThan(0.1)
    expect(steep.colour.p95).toBeLessThan(3)
    const left = ['oblique']
    const { oblique } = (await leftOut({ A: run(left) }, { left, blocks: 200, loadPhoto: photo })).results.A
    expect(oblique.hiddenPct).toBeGreaterThan(5)
    expect(oblique.shift.cells.p95).toBeLessThan(0.1)
  })

  it('are scored apart where the view is oblique, and the steep blocks alone are compared', async () => {
    const left = ['oblique', 'left']
    const out = await leftOut({ A: runWithout(left), B: runWithout(left) }, { left })
    expect(out.comparable).toBe(true)
    const { steep, oblique } = out.results.A
    expect(steep.photos.map((p) => p.name)).toEqual(['left'])
    expect(oblique.photos.map((p) => p.name)).toEqual(['oblique'])
    expect(oblique.shift.cells.p95).toBeLessThan(0.1)
    const alone = await leftOut({ A: runWithout(['oblique']), B: runWithout(['oblique']) }, { left: ['oblique'] })
    expect(alone.results.A.steep.available).toBe(false)
    expect(alone.comparable).toBe(false)
  })

  it('follow a rolling shutter, as the run solved it', async () => {
    const { results } = await leftOut({ A: runWithout(['rolling']) }, { left: ['rolling'] })
    expect(results.A.steep.matchedPct).toBeGreaterThan(95)
    expect(results.A.steep.shift.cells.p95).toBeLessThan(0.05)
    const seen = cameras.get('rolling')
    const sim = { scale: 1, R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] } // prettier-ignore
    const { eyeAt, centre } = cameraOfReference(seen, lensOf(seen, 'rolling'), sim, frame)
    // At the first row it was half a readout behind.
    eyeAt([240, 0]).forEach((v, i) => expect(v - centre[i]).toBeCloseTo(-0.15 * seen.rs.v[i], 6))
    const X = [3, -7, 58]
    pointAt(lensOf(seen, 'rolling'), ...photoPixel(lensOf(seen, 'rolling'), X), X[2]).forEach((v, i) =>
      expect(v).toBeCloseTo(X[i], 3),
    )
  })
})

describe('a block with empty cells', () => {
  const [size, search] = [32, 6]
  const m = size + 2 * blockMargin(search)
  const f = colour[0]
  const at = (n, shift) =>
    Float32Array.from({ length: n * n }, (_, i) => f(((i % n) + shift) * 0.1, Math.floor(i / n) * 0.1))
  // Cell (margin, margin) of the window is the block's first, moved 1.4 cells.
  const windowOf = (empty) => {
    const margin = blockMargin(search)
    return Float32Array.from({ length: m * m }, (_, i) =>
      empty(i % m, Math.floor(i / m)) ? NaN : f(((i % m) - margin - 1.4) * 0.1, (Math.floor(i / m) - margin) * 0.1),
    )
  }
  const match = (empty) => matchBlock(at(size, 0), windowOf(empty), size, search, { minStd: 3, minShare: 0.75 })
  const rand = seededRandom(4)
  it.each([
    ['none', () => false],
    ['a fifth of them, scattered', () => rand() < 0.2],
    ['one side', (c) => c > 40],
  ])('is matched on the others: %s', (_, empty) => {
    const d = match(empty)
    expect(Math.abs(d.dx - 1.4)).toBeLessThan(0.05)
    expect(Math.abs(d.dy)).toBeLessThan(0.05)
  })
  it('is one with no data, not one beyond the search, when no place has enough of them', () => {
    const inMiddle = (v) => Math.abs(v - (m - 1) / 2) < 12.9
    expect(match((c, r) => inMiddle(c) && inMiddle(r))).toEqual({ why: 'noData' })
  })
})

describe('the shares of two runs', () => {
  it.each([
    // [name, A, B, comparable, smaller]
    ['equal within half a point', { coveragePct: 90 }, { coveragePct: 90.4 }, true, undefined],
    ['a point apart', { coveragePct: 90 }, { coveragePct: 89 }, false, 'B'],
    ['each smaller in one', { coveragePct: 90, keptPct: 70 }, { coveragePct: 80, keptPct: 80 }, false, 'B and A'],
    ['one not known', { coveragePct: null }, { coveragePct: 80 }, false, 'A'],
    ['none at all', {}, {}, false, null],
  ])('%s', (_, A, B, comparable, smaller) => {
    const out = comparison({ A, B })
    expect([out.comparable, out.smaller]).toEqual([comparable, smaller])
  })
  it.each([
    // [blocks, matched by A alone, by B alone, comparable, smaller]
    [100, 3, 0, true, undefined],
    [100, 5, 0, false, 'B'],
    [100, 0, 5, false, 'A'],
    [1000, 30, 22, true, undefined],
    [1000, 40, 22, false, 'B'],
    // Past chance, but less than half a hundredth of the blocks.
    [3000, 14, 0, true, undefined],
    [3000, 16, 0, false, 'B'],
  ])('of %i blocks, %i matched by A alone and %i by B alone: %s', (total, A, B, comparable, smaller) => {
    const out = comparison({ A: {}, B: {} }, { total, only: { A, B } })
    expect([out.comparable, out.smaller]).toEqual([comparable, smaller])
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
