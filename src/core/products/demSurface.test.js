import { describe, it, expect } from 'vitest'
import { topHeight, repairSurface, surfaceCells, takeSurface } from './demSurface.js'
import { rasterizeDem, demGeometry, rasterizeDemBlocks, demHalo } from './dem.js'

describe('topHeight', () => {
  // Sorted heights of one cell, a gap of 2 splitting them.
  it.each([
    ['the upper of two surfaces', [0, 0, 0, 5, 5], 5],
    ['not a single point above the surface', [0, 0, 0, 0, 0, 0, 0, 0, 0, 9], 0],
    ['the only point of a cell', [3], 3],
    ['the median of one continuous surface', [1, 2, 3, 4, 5], 3],
    ['the median where no group is large enough', [0, 5, 10], 5],
    ['a group of a tenth of the points', [...Array(27).fill(0), 7, 7, 7], 7],
  ])('takes %s', (_, zs, height) => {
    expect(topHeight(zs, 0, zs.length, 2)).toBe(height)
  })
})

// A plane of cells from `at(x, y)`, every cell measured, then repaired at cell size 1.
// `points(x, y)`: the points of a cell; `below(x, y)`: those of them far below its height.
function repaired(width, height, at, points = () => 4, below = () => 0) {
  const cells = surfaceCells(width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      cells.data[i] = at(x, y)
      cells.points[i] = points(x, y)
      cells.below[i] = below(x, y)
    }
  const measured = new Uint8Array(width * height).fill(1)
  repairSurface(cells, measured, width, height, 1)
  return { at: (x, y) => cells.data[y * width + x], measured: (x, y) => measured[y * width + x] }
}

describe('repairSurface', () => {
  it('closes a look through a crown, and leaves a passage open along one direction', () => {
    const hole = (x, y) => x >= 10 && x <= 12 && y >= 10 && y <= 12
    const passage = (x) => x === 30 || x === 31
    const r = repaired(48, 24, (x, y) => (hole(x, y) || passage(x) ? 0 : 20))
    expect([r.at(11, 11), r.measured(11, 11)]).toEqual([20, 0])
    expect([r.at(30, 11), r.measured(30, 11)]).toEqual([0, 1])
  })

  it('takes the scatter of the heights off, and keeps a step between two surfaces', () => {
    // Two levels 20 apart, each scattered by up to 0.4 either way, and one cell 2 off.
    let seed = 3
    const scatter = Array.from({ length: 400 }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.8)
    const level = (x) => (x < 10 ? 0 : 20)
    const r = repaired(20, 20, (x, y) => level(x) + (x === 5 && y === 5 ? 2 : scatter[y * 20 + x]))
    const off = []
    for (let y = 1; y < 19; y++) for (let x = 1; x < 19; x++) off.push(Math.abs(r.at(x, y) - level(x)))
    // From 0.2 on average; no cell of one level is moved towards the other.
    expect(off.reduce((a, v) => a + v, 0) / off.length).toBeLessThan(0.1)
    expect(Math.max(...off)).toBeLessThan(0.4)
  })

  // Ground of 40 × 40 cells that rises to `height` by the share `shape(x, y)`, measured by four
  // points a cell that scatter evenly by `rough(x, y)` either way: what is left of the rise, as
  // a share, between the cells `seen(x, y)` and those at 0; and of the scatter of these.
  function measuredGround({ height = 0, shape = () => 0, seen = shape, rough = () => 1 }) {
    let seed = 5
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const side = 40,
      cells = surfaceCells(side * side),
      place = (i) => [i % side, Math.floor(i / side)]
    for (let i = 0; i < side * side; i++) {
      const at = place(i)
      const zs = Float64Array.from({ length: 4 }, () => height * shape(...at) + rough(...at) * (2 * next() - 1))
      takeSurface(cells, i, zs.sort(), 0, 4, 10)
    }
    const meanOf = (data, take) => {
      const own = [...data].filter((_, i) => take(...place(i)))
      return own.reduce((a, z) => a + z, 0) / own.length
    }
    const flat = (x, y) => !shape(x, y)
    const squares = (data) => data.map((z) => z * z)
    const rise = (data) => meanOf(data, seen) - meanOf(data, flat)
    const middle = cells.middle.slice()
    repairSurface(cells, new Uint8Array(side * side).fill(1), side, side, 10)
    return {
      kept: rise(cells.data) / rise(middle),
      scatter: Math.sqrt(meanOf(squares(cells.data), flat) / meanOf(squares(middle), flat)),
    }
  }

  // Five standard errors of the middle half of four such points: 5 × √(1.2 × 1/3) / √4.
  const CLEAR = 1.58
  const column = (c) => (x) => x === c
  it.each([
    ['a cell', { shape: (x, y) => x % 8 === 4 && y % 8 === 4, height: CLEAR }, 0.9, 0.5],
    ['a line of cells', { shape: (x) => x % 10 === 5, height: CLEAR }, 0.9, 0.5],
    ['a ditch of a cell', { shape: (x) => x % 10 === 5, height: -CLEAR }, 0.9, 0.5],
    ['the edge of a kerb', { shape: (x) => x >= 20, height: CLEAR, seen: column(20) }, 0.9, 0.5],
    [
      'a low kerb beside rough grass',
      { shape: (x) => x >= 20, height: 2.9, seen: column(20), rough: (x) => (x > 20 ? 7.5 : 1) },
      0.9,
      0.5,
    ],
    [
      'waves of eight cells',
      { shape: (x) => (1 + Math.cos((Math.PI * x) / 4)) / 2, height: 1.25 * CLEAR, seen: (x) => x % 8 === 0 },
      0.8,
      1.1,
    ],
    ['nothing of even ground', {}, null, 0.35],
  ])('keeps what stands clear of the scatter: %s', (_, ground, least, most) => {
    const { kept, scatter } = measuredGround(ground)
    if (least !== null) expect(kept).toBeGreaterThan(least)
    expect(scatter).toBeLessThan(most)
  })

  it('leaves the height of cells whose points lie at several heights, as in leaves', () => {
    const cells = surfaceCells(400)
    for (let i = 0; i < 400; i++) {
      const top = (i * 7) % 5
      takeSurface(
        cells,
        i,
        Float64Array.of(-8, -6, 0, 0.5, 1, 1.5, 2).map((z) => z + top),
        0,
        7,
        2,
      )
    }
    const before = cells.data.slice()
    repairSurface(cells, new Uint8Array(400).fill(1), 20, 20, 2)
    expect(cells.data).toEqual(before)
  })

  it('lowers no scattered surface with cells missing from it', () => {
    let seed = 9
    const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const cells = surfaceCells(10000)
    for (let i = 0; i < 10000; i++)
      if (next() >= 1 / 3) {
        cells.data[i] = (next() - 0.5) * 0.8
        cells.points[i] = 1
      }
    const measured = Uint8Array.from(cells.data, (v) => (Number.isNaN(v) ? 0 : 1))
    repairSurface(cells, measured, 100, 100, 1)
    let sum = 0,
      count = 0
    for (let y = 1; y < 99; y++)
      for (let x = 1; x < 99; x++)
        if (measured[y * 100 + x]) {
          sum += cells.data[y * 100 + x]
          count++
        }
    expect(Math.abs(sum / count)).toBeLessThan(0.008)
  })

  it('takes a small clump above the ground away, and keeps a building', () => {
    const clump = (x, y) => x >= 5 && x <= 7 && y >= 5 && y <= 6
    const building = (x, y) => x >= 20 && x <= 39 && y >= 10 && y <= 29
    const r = repaired(
      48,
      40,
      (x, y) => (clump(x, y) ? 30 : building(x, y) ? 8 : 0),
      (x, y) => (clump(x, y) ? 2 : 4),
    )
    expect([r.at(6, 5), r.measured(6, 5)]).toEqual([0, 0])
    expect([r.at(30, 20), r.at(20, 10), r.measured(20, 10)]).toEqual([8, 8, 1])
  })

  // An object of 8 × 8 cells, a house at cells of a metre: what the cloud says of it
  // decides, not its size. The ground around holds 4 points a cell.
  const house = (x, y) => x >= 12 && x <= 19 && y >= 12 && y <= 19
  it.each([
    ['keeps one with as many points a cell as the ground around it', 4, 0, 8],
    ['keeps one with three quarters of them', 3, 0, 8],
    ['takes one with half of them away', 2, 0, 0],
    ['keeps a crown that lets one point in six through to the ground', 6, 1, 8],
    ['takes one with most of its points at the ground away', 5, 4, 0],
    ['takes one away under which the ground is seen as beside it, however dense', 12, 4, 0],
  ])('%s', (_, points, below, height) => {
    const r = repaired(
      32,
      32,
      (x, y) => (house(x, y) ? 8 : 0),
      (x, y) => (house(x, y) ? points : 4),
      (x, y) => (house(x, y) ? below : 0),
    )
    expect([r.at(15, 15), r.measured(15, 15)]).toEqual([height, height ? 1 : 0])
  })

  // An inner yard of 8 × 8 cells among roofs of 10 points a cell.
  it.each([
    ['leaves a yard low with as many points a cell as the roof', 10, 0, 1],
    ['leaves it low all over with nine tenths of them', 9, 0, 1],
    ['closes a gap of that size with few points', 2, 20, 0],
  ])('%s', (_, points, height, measured) => {
    const yard = (x, y) => x >= 12 && x <= 19 && y >= 12 && y <= 19
    const r = repaired(
      32,
      32,
      (x, y) => (yard(x, y) ? 0 : 20),
      (x, y) => (yard(x, y) ? points : 10),
    )
    const cells = []
    for (let y = 12; y <= 19; y++) for (let x = 12; x <= 19; x++) cells.push([r.at(x, y), r.measured(x, y)])
    expect(cells).toEqual(cells.map(() => [height, measured]))
  })
})

// Numbers in [0, 1) from a seed.
function random(seed) {
  return () => (seed = (seed * 16807) % 2147483647) / 2147483647
}

// What stays of shapes over flat ground, sampled with 4 points a cell, at cells of 5 cm,
// half a metre and a metre, lying on the grid and half a cell off it.
describe('an object or a clump', () => {
  const disc = (cx, cy, r) => (x, y) => Math.hypot(x - cx, y - cy) <= r
  const square = (x0, y0, side) => (x, y) => x >= x0 && x < x0 + side && y >= y0 && y < y0 + side
  // Each shape from its corner `o`: parts with a footprint, a height, and the share of
  // their points that reach the ground (`through`) or are added over it (`extra`, points
  // a cell, in the air over ground seen as beside it).
  const SHAPES = {
    'a shed of 2 m, 2.5 m high': [2, (o) => [{ covers: square(o, o, 2), z: 2.5 }]],
    'a kiosk of 3 m': [3, (o) => [{ covers: square(o, o, 3), z: 3 }]],
    'a house of 7 m': [7, (o) => [{ covers: square(o, o, 7), z: 7 }]],
    'a chimney of 40 cm': [0.4, (o) => [{ covers: square(o, o, 0.4), z: 2 }]],
    'a tree with ground returns': [6, (o) => [{ covers: disc(o + 3, o + 3, 3), z: 6, through: 0.2 }]],
    'an orchard of crowns of 2 m': [
      8,
      (o) =>
        [0, 3, 6].flatMap((dx) =>
          [0, 3, 6].map((dy) => ({ covers: disc(o + dx + 1, o + dy + 1, 1), z: 6, through: 0.2 })),
        ),
    ],
    'a mast of 20 cm': [0.2, (o) => [{ covers: square(o, o, 0.2), z: 10 }]],
    'a clump of 35 cm in the air': [0.35, (o) => [{ covers: square(o, o, 0.35), z: 30, extra: 32 }]],
  }
  // The parts of a shape that hold a cell of the DEM at more than half their height.
  function kept(name, cell, off) {
    const [size, partsAt] = SHAPES[name]
    const next = random(7)
    const n = Math.ceil(size / cell) + 28
    const o = 14 * cell + off * cell
    const parts = partsAt(o)
    const points = []
    for (let j = 0; j < 2 * n; j++)
      for (let i = 0; i < 2 * n; i++) {
        const x = ((i + 0.25 + 0.5 * next()) * cell) / 2,
          y = ((j + 0.25 + 0.5 * next()) * cell) / 2
        const part = parts.find((p) => !p.extra && p.covers(x, y))
        points.push({ x, y, z: part && next() >= (part.through ?? 0) ? part.z : 0 })
      }
    for (const p of parts.filter((p) => p.extra))
      for (let k = 0; k < p.extra * Math.max(1, (size / cell) ** 2); k++)
        points.push({ x: o + next() * size, y: o + next() * size, z: p.z })
    const grid = rasterizeDem(points, {
      gsd: cell,
      aggregate: 'surface',
      fillMethod: 'none',
      maxGrid: Infinity,
      bounds: { minX: 0, minY: 0, maxX: n * cell - 1e-9, maxY: n * cell - 1e-9 },
      cover: true,
    })
    const standing = parts.filter((p) =>
      grid.data.some((z, i) => {
        if (!(z > p.z / 2)) return false
        const x = grid.originX + ((i % grid.width) + 0.5) * cell,
          y = grid.originY - (Math.floor(i / grid.width) + 0.5) * cell
        // a cell the part reaches into
        for (let dy = -0.5; dy <= 0.5; dy += 0.25)
          for (let dx = -0.5; dx <= 0.5; dx += 0.25)
            if (p.covers(x + 0.999 * dx * cell, y + 0.999 * dy * cell)) return true
        return false
      }),
    )
    return `${standing.length}/${parts.length}`
  }

  // [cells of 5 cm, 50 cm, 1 m], each on the grid and half a cell off it. An object
  // smaller than a cell is not in the DEM at that cell size (0/1).
  it.each([
    ['a shed of 2 m, 2.5 m high', ['1/1 1/1', '1/1 1/1', '1/1 1/1']],
    ['a kiosk of 3 m', ['1/1 1/1', '1/1 1/1', '1/1 1/1']],
    ['a house of 7 m', ['1/1 1/1', '1/1 1/1', '1/1 1/1']],
    ['a chimney of 40 cm', ['1/1 1/1', '1/1 0/1', '0/1 0/1']],
    ['a tree with ground returns', ['1/1 1/1', '1/1 1/1', '1/1 1/1']],
    ['an orchard of crowns of 2 m', ['9/9 9/9', '9/9 9/9', '9/9 0/9']],
    ['a mast of 20 cm', ['1/1 1/1', '0/1 0/1', '0/1 0/1']],
    ['a clump of 35 cm in the air', ['0/1 0/1', '0/1 0/1', '0/1 0/1']],
  ])('%s', (name, table) => {
    expect([0.05, 0.5, 1].map((cell) => `${kept(name, cell, 0)} ${kept(name, cell, 0.5)}`)).toEqual(table)
  })

  it.each([
    ['one point', 1],
    ['two points', 2],
  ])('takes a clump of %s a cell away over ground sampled at random, one a cell', (_, per) => {
    const next = random(11)
    const points = []
    for (let k = 0; k < 40 * 40; k++) points.push({ x: next() * 40, y: next() * 40, z: 0 })
    // In the air in every cell of a clump of 7 × 7.
    for (let r = 0; r < 7; r++)
      for (let c = 0; c < 7; c++) for (let p = 0; p < per; p++) points.push({ x: 16.5 + c, y: 16.5 + r, z: 30 })
    points.push({ x: 0, y: 0, z: 0 }, { x: 40, y: 40, z: 0 })
    const grid = rasterizeDem(points, { gsd: 1, aggregate: 'surface', fillMethod: 'none', maxGrid: Infinity })
    // Of the 49 cells at most a lone one, which no measure tells from the ground's noise.
    expect(grid.data.filter((z) => z > 15).length).toBeLessThanOrEqual(1)
  })
})

// Ground and tree crowns seen through, clumps of wrong points in the air and unmeasured
// patches: every rule has work, across the borders of small blocks.
function scene() {
  let seed = 5
  const random = () => {
    seed = (1664525 * seed + 1013904223) >>> 0
    return seed / 4294967296
  }
  const xyz = []
  for (let y = 0; y < 150; y++)
    for (let x = 0; x < 200; x++) {
      if (x % 47 < 6 && y % 31 < 9) continue // unmeasured
      const crown = Math.hypot((x % 40) - 20, (y % 40) - 20) < 9
      // Cells that their own points settle beside cells in doubt.
      for (let i = 0; i < 3 + ((x + 2 * y) % 4); i++) {
        const top = crown && random() < 0.6 ? 25 : 0
        xyz.push(x + random(), y + random(), top + 0.05 * x + random())
      }
      if (x % 63 === 40 && y % 58 === 3)
        for (let i = 0; i < 40; i++) xyz.push(x + 2 * random(), y + 2 * random(), 80 + random())
    }
  return Float64Array.from(xyz)
}

describe('a top-surface DEM', () => {
  const pos = scene()
  const count = pos.length / 3
  const opts = { gsd: 1, aggregate: 'surface', fillMethod: 'idw', fillRadius: 2, maxGrid: Infinity }
  const bytes = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)
  const whole = rasterizeDem({ pos, count }, opts)

  it('is the same bits built in blocks', async () => {
    const geom = demGeometry({ pos, count }, opts)
    const data = new Float32Array(geom.width * geom.height),
      measured = new Uint8Array(geom.width * geom.height)
    await rasterizeDemBlocks(
      pos,
      count,
      geom,
      { ...opts, blockSize: demHalo(opts) },
      {
        onBlock: (b) => {
          for (let r = 0; r < b.height; r++) {
            const at = (b.row0 + r) * geom.width + b.col0
            data.set(b.data.subarray(r * b.width, (r + 1) * b.width), at)
            measured.set(b.measured.subarray(r * b.width, (r + 1) * b.width), at)
          }
        },
      },
    )
    expect(bytes(data).equals(bytes(whole.data))).toBe(true)
    expect(measured.map((m) => (m ? 255 : 0))).toEqual(whole.support)
  })

  it('is the same bits whatever the order of the points', () => {
    const reversed = new Float64Array(pos.length)
    for (let i = 0, j = pos.length - 3; i < pos.length; i += 3, j -= 3) reversed.set(pos.subarray(i, i + 3), j)
    const other = rasterizeDem({ pos: reversed, count }, opts)
    expect(bytes(other.data).equals(bytes(whole.data))).toBe(true)
    expect(other.support).toEqual(whole.support)
  })
})
