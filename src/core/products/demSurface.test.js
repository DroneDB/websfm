import { describe, it, expect } from 'vitest'
import { topHeight, repairSurface, surfaceCells } from './demSurface.js'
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
// `points(x, y)`: the points of a cell; `under(x, y)`: whether it holds points far below.
function repaired(width, height, at, points = () => 4, under = () => 0) {
  const cells = surfaceCells(width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      cells.data[i] = at(x, y)
      cells.points[i] = points(x, y)
      cells.under[i] = under(x, y)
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
  // decides, not its size.
  const house = (x, y) => x >= 12 && x <= 19 && y >= 12 && y <= 19
  it.each([
    ['keeps one with as many points a cell as the ground around it', 4, 0, 8],
    ['takes one with fewer points a cell away', 3, 0, 0],
    ['takes one with something seen under it away, however many its points', 9, 1, 0],
  ])('%s', (_, points, under, height) => {
    const r = repaired(
      32,
      32,
      (x, y) => (house(x, y) ? 8 : 0),
      (x, y) => (house(x, y) ? points : 4),
      (x, y) => (house(x, y) ? under : 0),
    )
    expect([r.at(15, 15), r.measured(15, 15)]).toEqual([height, height ? 1 : 0])
  })

  it.each([
    ['keeps an inner yard with as many points a cell as the roof around it', 4, 0, 1],
    ['closes a gap of that size with fewer points', 1, 20, 0],
  ])('%s', (_, points, height, measured) => {
    const yard = (x, y) => x >= 12 && x <= 19 && y >= 12 && y <= 19
    const r = repaired(
      32,
      32,
      (x, y) => (yard(x, y) ? 0 : 20),
      (x, y) => (yard(x, y) ? points : 4),
    )
    // Its middle and its corner alike.
    for (const [x, y] of [
      [15, 15],
      [12, 12],
    ])
      expect([r.at(x, y), r.measured(x, y)]).toEqual([height, measured])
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
      for (let i = 0; i < 3; i++) {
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
