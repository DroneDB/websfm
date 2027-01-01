// The surface scores against a made-up scan: ground that rises and rolls a little, houses
// with flat and pitched roofs and a few trees, with errors planted in a second sampling of it.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { encodeLas14Points, writeLas14Header } from '../../../src/core/io/las.js'
import { compareOutputs } from './compare.mjs'
import { resultJson } from './lib/cli.mjs'
import { buildSurface, CLASS } from './lib/lidarSurface.mjs'
import { cloudProduct, demProduct, meshProduct, scoreSurface } from './lib/lidarScore.mjs'
import { buildGrid, cellAt, createSurface } from './lib/pointGrid.mjs'
import { gridMesh } from './lib/testScenes.mjs'
import { surfaceScore } from './lidar-score.mjs'

const SIDE = 100
const ground = (x, y) => 20 + 0.03 * x + 0.01 * y + 0.4 * Math.sin(x / 9) * Math.cos(y / 11)
// [x0, x1, y0, y1, eaves above 20 m, rise of the roof for each metre from the long edge]
const HOUSES = [
  [12, 30, 14, 26, 8, 0],
  [62, 80, 12, 30, 9, 0.5],
  [18, 34, 62, 84, 10, 0.3],
  [66, 90, 68, 80, 7, 0],
  [44, 58, 44, 58, 8, 0.4],
]
const TREES = [
  [46, 20, 5],
  [78, 48, 6],
  [20, 45, 4],
]
const houseAt = (x, y) => HOUSES.find(([x0, x1, y0, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)
const roof = ([x0, x1, y0, y1, eaves, rise], x, y) =>
  20 + eaves + rise * (x1 - x0 > y1 - y0 ? Math.min(y - y0, y1 - y) : Math.min(x - x0, x1 - x))
const top = (x, y) => {
  const house = houseAt(x, y)
  return house ? roof(house, x, y) : ground(x, y)
}
const inTree = (x, y) => TREES.some(([cx, cy, r]) => Math.hypot(x - cx, y - cy) < r)

function normal(rand) {
  return () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())
}

/** The scene sampled about every `spacing` m: packed xyz and, a point, whether it is leaves. */
function sample({ seed = 1, spacing = 0.25, noise = 0.005 } = {}) {
  const rand = seededRandom(seed),
    gauss = normal(rand)
  const pos = [],
    multi = []
  for (let j = 0; j < SIDE / spacing; j++)
    for (let i = 0; i < SIDE / spacing; i++) {
      const x = (i + rand()) * spacing,
        y = (j + rand()) * spacing
      const leaves = inTree(x, y) && !houseAt(x, y)
      pos.push(x, y, leaves ? ground(x, y) + 1 + 5 * rand() : top(x, y) + noise * gauss())
      multi.push(leaves ? 1 : 0)
    }
  return { pos: Float32Array.from(pos), multi: Uint8Array.from(multi) }
}

const moved = (pos, fn) => {
  const out = Float32Array.from(pos)
  for (let i = 0; i < out.length; i += 3) out.set(fn(pos[i], pos[i + 1], pos[i + 2], i / 3), i)
  return out
}
const kept = (pos, keep) => {
  const out = []
  for (let i = 0; i < pos.length; i += 3) if (keep(pos[i], pos[i + 1])) out.push(pos[i], pos[i + 1], pos[i + 2])
  return Float32Array.from(out)
}

/** The points in the order that `rank(i)` gives them, and their echo flags with them. */
const reordered = ({ pos, multi }, rank) => {
  const n = pos.length / 3
  const order = Array.from({ length: n }, (_, i) => [rank(i), i])
    .sort((a, b) => a[0] - b[0])
    .map(([, i]) => i)
  return {
    pos: Float32Array.from(order.flatMap((i) => [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]])),
    multi: Uint8Array.from(order, (i) => multi[i]),
  }
}
const ORDERS = [
  ['reversed', () => (i) => -i],
  ['shuffled', () => seededRandom(8)],
]

const options = { samples: 60_000, alignSamples: 40_000 }
let surface, cloud, clean
beforeAll(() => {
  surface = buildSurface(sample())
  cloud = sample({ seed: 2 }).pos
  clean = scoreSurface(surface, cloudProduct(cloud), options)
})

describe('the classes of a scan', () => {
  it.each([
    ['open ground', 5, 5, CLASS.flat],
    ['a flat roof', 20, 20, CLASS.raised],
    ['a pitched roof', 66, 20, CLASS.raised],
    ['the wall of a house', 12, 20, CLASS.other],
    ['a tree', 78, 48, CLASS.vegetation],
  ])('%s', (_, x, y, cls) => {
    expect(surface.cls[cellAt(surface.grid, x, y)]).toBe(cls)
  })

  it('drops a point that stands alone', () => {
    const scan = sample({ spacing: 0.5 })
    const pos = Float32Array.from([...scan.pos, 50, 50, 90])
    const built = buildSurface({ pos, multi: Uint8Array.from([...scan.multi, 0]) })
    expect(built.lone - buildSurface(scan).lone).toBe(1)
    expect(built.top[cellAt(built.grid, 50, 50)]).toBeLessThan(40)
  })
})

describe('the order of the points', () => {
  // A cloud as a program writes it, photo after photo: the points of the first are the worst.
  const gauss = normal(seededRandom(4))
  const photos = [0.06, 0.02, 0.01].map((noise, k) =>
    moved(sample({ seed: 20 + k, spacing: 0.3 }).pos, (x, y, z) => [x, y, z + noise * gauss()]),
  )
  const pos = Float32Array.from(photos.flatMap((p) => [...p]))
  const written = { pos, multi: new Uint8Array(pos.length / 3) }
  it.each(ORDERS)('a cloud %s has the same score', (_, rank) => {
    const score = (c) => scoreSurface(surface, cloudProduct(c.pos), options)
    expect(score(reordered(written, rank()))).toEqual(score(written))
  })
  it.each(ORDERS)('a scan %s has the same surface', (_, rank) => {
    const scan = sample({ seed: 6, spacing: 0.2 })
    expect(buildSurface(reordered(scan, rank()))).toEqual(buildSurface(scan))
  })
  it('points of one place are ordered by what they carry', () => {
    const grid = (extra) => buildGrid(Float32Array.from([1, 1, 1, 1, 1, 1, 1, 1, 1]), 0.5, [Uint8Array.from(extra)])
    expect(grid([1, 0, 1])).toEqual(grid([0, 1, 1]))
  })
})

describe('the distance to the surface of sparse points', () => {
  // A slope with points 0.5 m apart: between them the nearest point is up to 35 cm away.
  const pos = []
  for (let x = 0; x <= 5; x += 0.5) for (let y = 0; y <= 5; y += 0.5) pos.push(x, y, 0.2 * x)
  const distance = createSurface(buildGrid(Float32Array.from(pos), 0.5))
  it.each([
    ['between the points', 2.25, 2.25, 0.45, 0],
    ['3 cm above, along the normal', 2.25, 2.25, 0.48, 0.03 / Math.hypot(1, 0.2)],
    ['below', 3.25, 1.75, 0.55, -0.1 / Math.hypot(1, 0.2)],
  ])('%s', (_, x, y, z, d) => {
    expect(distance(x, y, z).d).toBeCloseTo(d, 5)
  })
  it('says nothing where no point is within a metre', () => {
    expect(distance(9, 9, 0)).toBeNull()
  })
})

describe('planted errors', () => {
  const score = (pos) => scoreSurface(surface, cloudProduct(pos), options)
  const rmsAdded = (out) => Math.sqrt(out.classes.flat.nmad ** 2 - clean.classes.flat.nmad ** 2)

  it('finds no error in a clean cloud', () => {
    const { alignment, classes, air, raisedLacking } = clean
    expect(alignment.shiftM.horizontal).toBeLessThan(0.01)
    expect(Math.abs(alignment.shiftM.z)).toBeLessThan(0.003)
    expect(Math.abs(alignment.scalePct)).toBeLessThan(0.05)
    expect(Math.abs(alignment.bendCm)).toBeLessThan(0.5)
    expect(classes.smooth.accuracyPct['5cm']).toBeGreaterThan(99)
    expect(classes.smooth.completenessPct['5cm']).toBeGreaterThan(99)
    expect(classes.all.missingPct).toBeLessThan(0.1)
    expect(air.above2m.points).toBe(0)
    expect(raisedLacking.pct).toBeLessThan(0.5)
  })

  const C = SIDE / 2
  // [name, the planted error of a point, the reported figure, its planted value]
  it.each([
    ['a sideways shift', (x, y, z) => [x + 0.1, y, z], (o) => o.alignment.shiftM.x, 0.1],
    ['a height offset', (x, y, z) => [x, y, z + 0.05], (o) => o.alignment.shiftM.z, 0.05],
    [
      'a scale error',
      (x, y, z) => [C + 1.01 * (x - C), C + 1.01 * (y - C), 23 + 1.01 * (z - 23)],
      (o) => o.alignment.scalePct,
      1,
    ],
    [
      'a bend',
      (x, y, z) => [x, y, z + (0.2 * ((x - C) ** 2 + (y - C) ** 2)) / clean.alignment.radiusM ** 2],
      (o) => o.alignment.bendCm,
      20,
    ],
  ])('%s', (_, error, figure, planted) => {
    const out = score(moved(cloud, error))
    expect(Math.abs(figure(out) - planted)).toBeLessThan(0.1 * planted)
    // The surface is judged without it.
    expect(Math.abs(out.classes.smooth.median - clean.classes.smooth.median)).toBeLessThan(0.01)
    expect(Math.abs(out.classes.smooth.p95 - clean.classes.smooth.p95)).toBeLessThan(0.01)
    expect(out.unaligned.smooth.p95).toBeGreaterThan(out.classes.smooth.p95)
  })

  it('noise', () => {
    const gauss = normal(seededRandom(9))
    const out = score(moved(cloud, (x, y, z) => [x, y, z + 0.03 * gauss()]))
    expect(Math.abs(rmsAdded(out) - 0.03)).toBeLessThan(0.003)
  })

  it('a missing area of 5 %', () => {
    // 22.4 m × 22.4 m of 100 m × 100 m.
    const out = score(kept(cloud, (x, y) => !(x > 70 && x < 92.4 && y > 36 && y < 58.4)))
    expect(Math.abs(out.classes.all.missingPct - clean.classes.all.missingPct - 5)).toBeLessThan(0.5)
  })

  it('points in the air, also above the scan and nowhere else', () => {
    const rand = seededRandom(5)
    const air = []
    while (air.length < 3 * 500) {
      const x = 2 + rand() * (SIDE - 4),
        y = 2 + rand() * (SIDE - 4)
      // Away from the trees, whose tops are where their leaves happen to be.
      if (TREES.some(([cx, cy, r]) => Math.hypot(x - cx, y - cy) < r + 2)) continue
      // 15 m above everything within a metre, or 3.5 m above it.
      let highest = -Infinity
      for (let dx = -1; dx <= 1; dx += 0.05)
        for (let dy = -1; dy <= 1; dy += 0.05)
          if (Math.hypot(dx, dy) <= 1) highest = Math.max(highest, top(x + dx, y + dy))
      air.push(x, y, highest + (air.length < 3 * 300 ? 15 : 3.5))
    }
    const out = score(Float32Array.from([...cloud, ...air]))
    expect(out.air.above2m.points).toBe(500)
    expect(out.air.above5m.points).toBe(300)
    expect(out.air.above2m.pct).toBeCloseTo((100 * 500) / out.air.points, 6)
  })

  it('a wire and a lamp of the scan are no false points, a speck beside them is', () => {
    // A wire 8 m above the ground with an echo every 1.2 m, which all stand alone, and the head
    // of a lamp, which the scan's own noise class took.
    const wire = [],
      lamp = []
    const rand = seededRandom(11)
    for (let y = 5; y < 42; y += 1.2) wire.push(38, y, ground(38, y) + 8)
    for (let i = 0; i < 8; i++) lamp.push(8 + 0.3 * rand(), 40 + 0.3 * rand(), ground(8, 40) + 6 + 0.1 * rand())
    const scan = sample()
    const strung = buildSurface({
      pos: Float32Array.from([...scan.pos, ...wire]),
      multi: Uint8Array.from([...scan.multi, ...new Uint8Array(wire.length / 3)]),
      noisy: Float32Array.from(lamp),
    })
    // The product has the southern half of the wire, denser than the scan, the lamp, and a
    // speck of ten points 1.5 m beside the wire.
    const own = []
    for (let y = 5; y < 23.5; y += 0.1) own.push(38.05, y, ground(38, y) + 8.05)
    const speck = []
    for (let i = 0; i < 10; i++) speck.push(39.5, 15 + 0.01 * i, ground(38, 15) + 8)
    const score = (...more) =>
      scoreSurface(strung, cloudProduct(Float32Array.from([...cloud, ...more.flat()])), options)
    const out = score(own, lamp, speck)
    const real = own.length / 3 + lamp.length / 3
    expect(out.air.above2m.points).toBe(real + 10)
    // The wire's points that lie 0.3 m and more along it from both echoes beside them (1.2 m
    // apart) stay false: 7 of each 12.
    const far = own.filter((y, i) => i % 3 === 1 && Math.abs(((y - 5 + 0.6) % 1.2) - 0.6) > 0.25).length
    expect(out.air.false2m.points).toBe(far + 10)
    expect(score(lamp, speck).air.false2m.points).toBe(10)
    // Of the 31 echoes of the wire it has those of the south, and the lamp.
    expect(Math.abs(out.thinThings.hanging.pct - 50)).toBeLessThan(6)
    expect(clean.thinThings.hanging.places).toBe(0)
    expect(score().thinThings.hanging.pct).toBe(0)
  })

  it('a pole of the scan, which a product has or lacks', () => {
    const pole = []
    for (let h = 0.3; h < 7; h += 0.2) pole.push(40, 40, ground(40, 40) + h)
    const scan = sample()
    const built = buildSurface({
      pos: Float32Array.from([...scan.pos, ...pole]),
      multi: Uint8Array.from([...scan.multi, ...new Uint8Array(pole.length / 3)]),
    })
    const has = (pos) => scoreSurface(built, cloudProduct(Float32Array.from(pos)), options).thinThings.poles
    expect(has(cloud)).toMatchObject({ pct: 0, byChancePct: 0 })
    expect(has([...cloud, ...pole])).toMatchObject({ pct: 100, byChancePct: 0 })
    // The 3.4 m of it that are high enough, in cubes of half a metre.
    expect(Math.abs(has(cloud).places - 7.5)).toBeLessThan(1)
  })

  // A DEM of the scene at 0.25 m, row 0 in the north, `height` in place of the scene's own.
  const dem = (height) => {
    const cell = 0.25,
      n = SIDE / cell
    const data = new Float32Array(n * n)
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) data[r * n + c] = height((c + 0.5) * cell, SIDE - (r + 0.5) * cell)
    return scoreSurface(
      surface,
      demProduct({ data, width: n, height: n, x0: 0, y0: SIDE, dx: cell, dy: cell }),
      // Squares of a metre: the scan has 16 points in each, and every wall is on their border.
      { ...options, stepCell: 1 },
    )
  }

  it('a DEM: a house that it lacks, and a spike that it has', () => {
    const whole = dem(top)
    expect(whole.classes.smooth.completenessPct['5cm']).toBeGreaterThan(99)
    // A DEM of the ground and the roofs has no tree.
    expect(whole.raisedLacking.classes.raised.pct).toBeLessThan(0.5)
    expect(whole.raisedLacking.classes.vegetation.pct).toBeGreaterThan(90)
    const [x0, x1, y0, y1] = HOUSES[0]
    const out = dem((x, y) => {
      if (x > x0 && x < x1 && y > y0 && y < y1) return ground(x, y)
      return Math.abs(x - 40) < 1 && Math.abs(y - 70) < 1 ? 60 : top(x, y)
    })
    const share = ((x1 - x0) * (y1 - y0)) / HOUSES.reduce((s, h) => s + (h[1] - h[0]) * (h[3] - h[2]), 0)
    // Its rim of a metre has the ground within reach sideways, which is no matter: the DEM
    // is as low there.
    expect(Math.abs(out.raisedLacking.classes.raised.pct - 100 * share)).toBeLessThan(3)
    expect(out.air.above5m.points).toBe(64)
  })

  it('a DEM whose houses are half a metre too wide', () => {
    const exact = dem(top).steps,
      { steps } = dem((x, y) => {
        const house = HOUSES.find(([x0, x1, y0, y1]) => x > x0 - 0.5 && x < x1 + 0.5 && y > y0 - 0.5 && y < y1 + 0.5)
        return house ? roof(house, x, y) : top(x, y)
      })
    for (const of of ['highest', 'mean']) {
      expect(exact[of].within2Of.solid.rmse).toBeLessThan(0.1)
      expect(steps[of].away.rmse - exact[of].away.rmse).toBeLessThan(0.01)
      // Two squares each side of a wall are beside a step, and one of the four is too high.
      expect(Math.abs(steps[of].within2Of.solid.tooHighPct - 25)).toBeLessThan(3)
      // It has no trees at all.
      expect(steps[of].within2Of.vegetation.tooLowPct).toBeGreaterThan(30)
    }
    // That square is half filled (a quarter at a corner): its highest is wrong by the whole
    // wall, its mean by half.
    const [highest, mean] = ['highest', 'mean'].map((of) => steps[of].within2Of.solid.mean)
    expect(Math.abs(highest / mean - 2)).toBeLessThan(0.1)
  })

  it('a mesh of the ground is measured to its triangles', () => {
    const mesh = gridMesh({ x1: SIDE, y1: SIDE, n: 200, z: ground })
    const out = scoreSurface(surface, meshProduct(mesh, { samples: 200_000 }), options)
    expect(out.classes.flat.accuracyPct['5cm']).toBeGreaterThan(99)
    expect(out.classes.flat.completenessPct['5cm']).toBeGreaterThan(99)
    expect(out.classes.raised.completenessPct['10cm']).toBe(0)
    expect(out.raisedLacking.available).toBe(false)
  })

  it('refuses a product that does not overlap the scan', () => {
    expect(() => score(moved(cloud, (x, y, z) => [x + 500, y, z]))).toThrow(/do not overlap/)
  })
})

describe('the command line', () => {
  it('stores the prepared scan once, and its results can be compared', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'score-lidar-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const lasFile = async (name, { pos, multi }) => {
      const n = pos.length / 3
      const origin = [500000, 4000000, 0]
      const scale = [0.001, 0.001, 0.001]
      const points = encodeLas14Points({
        n,
        getX: (i) => origin[0] + pos[3 * i],
        getY: (i) => origin[1] + pos[3 * i + 1],
        getZ: (i) => pos[3 * i + 2],
        scale,
        offset: origin,
        native: { numberOfReturns: multi.map((m) => 1 + m) },
      })
      const header = writeLas14Header({
        n,
        scale,
        offset: origin,
        recordLength: 30,
        bbox: { minX: 500000, minY: 4000000, minZ: 0, maxX: 500100, maxY: 4000100, maxZ: 60 },
      })
      const path = join(dir, name)
      await writeFile(path, Buffer.concat([header, points]))
      return path
    }
    await lasFile('scan.las', sample({ spacing: 0.5 }))
    const product = await lasFile('cloud.las', sample({ seed: 3, spacing: 0.5 }))
    const config = join(dir, 'config.json')
    const lidar = { dir: join(dir, 'scan.las'), crs: 'EPSG:32632', surface: join(dir, 'surface') }
    await writeFile(config, JSON.stringify({ reference: { lidar } }))

    const lines = []
    const prepared = await surfaceScore({ config }, (m) => lines.push(m))
    expect(prepared.points).toBe(40_000)
    const built = lines.length
    const out = await surfaceScore({ config, cloud: product, samples: '20000' }, (m) => lines.push(m))
    expect(out.basis.scan).toBe(prepared.scan)
    expect(lines.slice(built).join('\n')).not.toMatch(/classes|ground under/)
    expect(out.classes.smooth.accuracyPct['10cm']).toBeGreaterThan(99)
    const again = JSON.parse(resultJson(out))
    expect(compareOutputs(again, again).comparable).toBe(true)
  })
})
