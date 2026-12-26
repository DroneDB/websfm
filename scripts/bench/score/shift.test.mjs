import { describe, expect, it } from 'vitest'
import { undistortPixel } from '../../../src/core/sfm/distortion.js'
import { scoreDem } from './dem.mjs'
import { leftOutScore } from './leftout.mjs'
import { orthoShift } from './ortho-shift.mjs'
import { GRID, rasterOf, waves } from './lib/testScenes.mjs'

const tex = [waves(1, 0.6, 3), waves(2, 0.6, 3), waves(3, 0.6, 3)]
const colour = tex.map((f) => (E, N) => 128 + 50 * f(E, N))
const terrain = waves(4, 1.5, 6)
const height = (E, N) => 100 + 2 * terrain(E, N)
// The content moved `east` and `north` cells.
const moved = (f, east, north) => (E, N) => f(E - east * GRID.cell, N - north * GRID.cell)
const options = { size: 32, search: 6, blocks: 60 }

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
  return { R, C, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), lens }
}
const cameras = new Map([
  ['left', camera([17, -15, 62], 0.05)],
  ['a', camera([5, -5, 60], 0.02)],
  ['b', camera([28, -8, 61], -0.03)],
  ['c', camera([9, -27, 59], 0)],
  ['d', camera([30, -30, 63], 0.04)],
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
      return [name, { R, C, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), lens }]
    }),
  )
}

const frame = {
  crs: GRID.crs,
  toCrs: ([x, y, z]) => [x + GRID.x0, y + GRID.y0, z],
  toModel: ([e, n, z]) => [e - GRID.x0, n - GRID.y0, z],
}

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
    const run = new Map([...cameras].filter(([name]) => name !== 'left'))
    const out = await leftOutScore({
      run: { cameras: run, frame },
      reference: { cameras: referenceRun() },
      leftOut: ['left'],
      dem: rasterOf([ground], { width: 384, height: 320 }),
      // The prediction shows the truth, so the orthophoto's error is read with the other sign.
      ortho: rasterOf(
        colour.map((f) => moved(f, -east, -north)),
        { width: 384, height: 320 },
      ),
      loadPhoto: async () => photoOf(cameras.get('left')),
      size: 32,
      search: 6,
      blocks: 30,
    })
    expect(out.colour.p95).toBeLessThan(east || north ? 40 : 1)
    expect(out.photos[0].refined.p50).toBeLessThan(0.1)
    return out.shift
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
    expect(Math.abs(s.p95 - length)).toBeLessThan(length ? 0.2 : 0.05)
    expect(Math.abs(s.medianEast - east)).toBeLessThan(tolerance)
    expect(Math.abs(s.medianNorth - north)).toBeLessThan(tolerance)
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
      () =>
        leftOutScore({
          run: { cameras: new Map([['a', cameras.get('a')]]), frame },
          reference: { cameras },
          leftOut: ['left'],
          dem: ortho,
          ortho,
        }),
      /only 1 cameras/,
    ],
    [
      'left-out of a photo the run used',
      () => leftOutScore({ run: { cameras, frame }, reference: { cameras }, leftOut: ['left'], dem: ortho, ortho }),
      /was not left out/,
    ],
  ])('%s', async (_, run, message) => {
    await expect(run()).rejects.toThrow(message)
  })
})
