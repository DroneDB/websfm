import { describe, expect, it } from 'vitest'
import {
  cellInHeightUnits,
  planTerrainMesh,
  terrainGridOf,
  terrainMeshBytes,
  triangulateTerrain,
} from './terrainMesh.js'

const plane = (width, height, z) => {
  const data = new Float32Array(width * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data[y * width + x] = z(x, y)
  return { width, height, data, read: (row, rows) => data.subarray(row * width, (row + rows) * width) }
}
const rough = (x, y) => 3 * Math.sin(x / 7) * Math.cos(y / 5) + ((x * 7919 + y * 104729) % 13) / 20
const holed = (x, y) => ((x - 20) ** 2 + (y - 14) ** 2 < 30 || (x > 40 && y > 25) ? NaN : rough(x, y))
const build = (dem, options) => triangulateTerrain(dem, { maxError: 0.5, maxTriangles: 1e6, block: 16, ...options })

// Each cell of the grid against the triangles over it: the largest height difference, and
// whether a cell with a height is outside all of them or a hole inside one.
function measure(dem, mesh) {
  const { width, height, data } = dem
  const covered = new Uint8Array(width * height)
  let error = 0,
    holeCovered = 0
  for (let t = 0; t < mesh.count; t++) {
    const [a, b, c] = [0, 1, 2].map((k) => {
      const v = mesh.idx[3 * t + k]
      return mesh.vertices.subarray(3 * v, 3 * v + 3)
    })
    const det = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])
    // Rows run south, so counter-clockwise seen from above is negative on the grid.
    expect(det).toBeLessThan(0)
    for (let y = Math.min(a[1], b[1], c[1]); y <= Math.max(a[1], b[1], c[1]); y++)
      for (let x = Math.min(a[0], b[0], c[0]); x <= Math.max(a[0], b[0], c[0]); x++) {
        const wb = ((x - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (y - a[1])) / det
        const wc = ((b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])) / det
        if (wb < 0 || wc < 0 || wb + wc > 1 + 1e-12) continue
        const z = data[y * width + x]
        if (Number.isNaN(z)) {
          holeCovered++
          covered[y * width + x] = 1
          continue
        }
        covered[y * width + x] = 1
        error = Math.max(error, Math.abs(z - ((1 - wb - wc) * a[2] + wb * b[2] + wc * c[2])))
      }
  }
  return { error, holeCovered, covered }
}

// The edges of the mesh that one triangle alone uses, as pairs of grid positions.
function boundaryEdges(mesh) {
  const uses = new Map()
  for (let t = 0; t < mesh.count; t++)
    for (let k = 0; k < 3; k++) {
      const [a, b] = [mesh.idx[3 * t + k], mesh.idx[3 * t + ((k + 1) % 3)]].sort((p, q) => p - q)
      uses.set(`${a},${b}`, (uses.get(`${a},${b}`) ?? 0) + 1)
    }
  return [...uses]
    .filter(([, n]) => n === 1)
    .map(([key]) => key.split(',').map((v) => mesh.vertices.subarray(3 * v, 3 * v + 2)))
}

describe('triangulateTerrain', () => {
  it('keeps every cell within the bound, with fewer triangles for a larger one', async () => {
    const dem = plane(75, 58, rough)
    const fine = await build(dem, { maxError: 0.3 })
    const coarse = await build(dem, { maxError: 1.5 })
    for (const [mesh, bound] of [
      [fine, 0.3],
      [coarse, 1.5],
    ]) {
      const { error, covered } = measure(dem, mesh)
      expect(error).toBeLessThanOrEqual(bound + 1e-6)
      expect(covered.every((c) => c === 1)).toBe(true)
    }
    expect(coarse.count).toBeLessThan(fine.count)
    expect(fine.count).toBeLessThan(2 * 74 * 57)
  })

  it('has no crack between triangles or blocks', async () => {
    const dem = plane(75, 58, rough)
    const mesh = await build(dem, { maxError: 0.8 })
    // Every edge used once lies on the outline of the grid: no crack, no hanging vertex.
    for (const [a, b] of boundaryEdges(mesh))
      expect((a[0] === b[0] && (a[0] === 0 || a[0] === 74)) || (a[1] === b[1] && (a[1] === 0 || a[1] === 57))).toBe(
        true,
      )
  })

  it('leaves the holes of the DEM open', async () => {
    const dem = plane(75, 58, holed)
    const mesh = await build(dem, { maxError: 1 })
    const { error, holeCovered, covered } = measure(dem, mesh)
    expect(holeCovered).toBe(0)
    expect(error).toBeLessThanOrEqual(1 + 1e-6)
    // A cell is left out only beside a hole.
    for (let i = 0; i < covered.length; i++) {
      if (covered[i] || Number.isNaN(dem.data[i])) continue
      const x = i % 75,
        y = Math.floor(i / 75)
      const near = [-1, 0, 1].some((dy) => [-1, 0, 1].some((dx) => Number.isNaN(holed(x + dx, y + dy))))
      expect(near).toBe(true)
    }
  })

  it.each([
    ['one row', 40, 1, 0],
    ['one column', 1, 40, 0],
    ['one cell', 1, 1, 0],
    ['two cells a side', 2, 2, 2],
  ])('takes %s', async (_name, w, h, triangles) => {
    const mesh = await build(plane(w, h, () => 5))
    expect(mesh.count).toBe(triangles)
  })

  it('covers a constant height with the root squares alone', async () => {
    const mesh = await build(
      plane(65, 33, () => 120.5),
      { maxError: 0 },
    )
    // 4 × 2 blocks of 16 cells, two triangles each.
    expect(mesh.count).toBe(16)
    expect(mesh.error).toMatchObject({ max: 0, within: 1 })
  })

  it('stays within the triangle limit, and says how far the cells then are', async () => {
    const dem = plane(65, 49, rough)
    const mesh = await build(dem, { maxError: 0.01, maxTriangles: 500 })
    expect(mesh.count).toBeLessThanOrEqual(500)
    expect(mesh.count).toBeGreaterThan(450)
    // With no hole and whole root squares, their halves are the least.
    expect(mesh.leastTriangles).toBe(2 * 4 * 3)
    const { max, p95, within } = mesh.error
    expect(max).toBeCloseTo(measure(dem, mesh).error, 5)
    expect(max).toBeGreaterThan(0.01)
    expect(p95).toBeLessThanOrEqual(max)
    expect(within).toBeLessThan(0.5)
    expect((await build(dem, { maxError: 5 })).leastTriangles).toBeNull()
  })

  it('ends the mesh within the position tolerance of the outlines of holes', async () => {
    const dem = plane(75, 58, holed)
    const exact = await build(dem, { maxError: 1 })
    const mesh = await build(dem, { maxError: 1, tolerance: 1 })
    expect(mesh.count).toBeLessThan(exact.count)
    const { error, covered } = measure(dem, mesh)
    expect(error).toBeLessThanOrEqual(1 + 1e-6)
    const near = (i, hole) =>
      [-1, 0, 1].some((dy) =>
        [-1, 0, 1].some((dx) => Number.isNaN(holed((i % 75) + dx, Math.floor(i / 75) + dy)) === hole),
      )
    for (let i = 0; i < covered.length; i++) {
      const isHole = Number.isNaN(dem.data[i])
      // A cell is left out only beside a hole, and a hole covered only beside a cell.
      if (!isHole && !covered[i]) expect(near(i, true)).toBe(true)
      if (isHole && covered[i]) expect(near(i, false)).toBe(true)
    }
  })

  it('says when the outlines of the holes would leave the surface few of the limit', async () => {
    const dem = plane(75, 58, holed)
    expect(await build(dem, { maxTriangles: 20 })).toEqual({ tooMany: true })
  })

  it('makes cells of several DEM cells the mean of those with a height', async () => {
    const dem = plane(8, 8, (x, y) => (x < 2 && y < 2 && (x || y) ? NaN : x < 4 ? 10 + (x % 2) : NaN))
    const mesh = await build(dem, { factor: 2, maxError: 0 })
    // Columns of 2 × 2 cells: the first cell has 1 of 4 heights (a hole), the right half none.
    const heights = [...mesh.vertices].filter((_, i) => i % 3 === 2)
    expect(new Set(heights)).toEqual(new Set([10.5]))
    expect(Math.max(...[...mesh.vertices].filter((_, i) => i % 3 === 0))).toBe(1)
    expect(mesh.count).toBeGreaterThan(0)
  })
})

describe('planTerrainMesh', () => {
  const grid = terrainGridOf({ fullWidth: 40000, fullHeight: 30000, fullGsd: 0.05, originX: 0, originY: 0 })
  const options = { maxTriangles: 1e6 }

  it('takes the DEM cells where they fit, else the finest larger cells that do, else none', () => {
    const whole = terrainMeshBytes(grid, 1, options)
    expect(planTerrainMesh(grid, whole, options)).toMatchObject({ kind: 'same', plan: { factor: 1 } })
    expect(planTerrainMesh(grid, whole - 1, options)).toMatchObject({ kind: 'reduced', plan: { factor: 2 } })
    expect(planTerrainMesh(grid, 1e6, options).ok).toBe(false)
  })

  it('takes the colours from a thinner cloud before it takes larger cells', () => {
    const cloud = { ...options, cloudPoints: 50e6, pointBytes: 15 }
    const least = terrainMeshBytes(grid, 1, { ...options, colourBytes: 8e6 * 15 })
    const thin = planTerrainMesh(grid, least, cloud).plan
    expect(thin).toMatchObject({ factor: 1, colourStride: 7 })
    expect(thin.bytes).toBeLessThanOrEqual(least)
    expect(planTerrainMesh(grid, least + 50e6 * 15, cloud).plan.colourStride).toBe(1)
  })
})

describe('cellInHeightUnits', () => {
  it('measures a cell in the unit of the heights', () => {
    // A frame whose plane is in units a hundred times those of its heights.
    const toSfm = ([x, y, z]) => [100 * x, 100 * y, z]
    expect(cellInHeightUnits(toSfm, { width: 4, height: 4, gsd: 0.5, originX: 0, originY: 0 })).toBeCloseTo(50)
  })
})
