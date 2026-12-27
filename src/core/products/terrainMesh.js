// The terrain mesh: a 2.5D triangulation of a DEM with a bound on its height error. Pure.
//
// Right-triangulated irregular network (Evans, Kirkpatrick & Townsend 2001): a right
// isosceles triangle is split at the middle of its hypotenuse, so flat ground keeps large
// triangles and rough ground gets small ones. The vertices are DEM cell centres.
//
// The error of a triangle is the largest height difference between its plane and every
// cell it covers, not only the midpoint's, so the bound holds for each cell. A vertex's
// error is the largest of the triangles it would split and of the vertices below it in
// the hierarchy: splitting where it exceeds the bound then never leaves a crack, between
// triangles or between the blocks the DEM is read in. A triangle that covers both cells
// and holes has an infinite error, so it is split down to the cells, and what still
// touches a hole is left out.
//
// The DEM is read one row of blocks at a time. Beside it the run holds 5 bytes a cell (the
// vertex errors and which cells have a height), and nothing depends on timing or on the
// number of workers.

import { createCellIndex } from './cellIndex.js'
import { planWithReductions } from '../memLedger.js'

/** Side of the root squares in cells, a power of two: the largest triangle of a mesh. */
export const TERRAIN_BLOCK = 512
/** The cell sizes tried, in DEM cells a side: 1 is the DEM itself. */
export const TERRAIN_FACTORS = [1, 2, 4, 8, 16, 32, 64]
// The most of the triangle limit that the outlines of the holes may take where the height
// bound has to be raised: with more, too few triangles are left for the surface, and larger
// cells follow it closer (on a survey's DEM full of small holes, outlines at 88 % of the
// limit raised the bound to twenty times that of cells twice as large).
const HOLE_SHARE = 0.75
// The errors and validity of a vertex.
const BYTES_PER_VERTEX = 5
// Of a triangle of the result: its indices, about half a vertex (position, colour, the grid
// position on the way) and that vertex's slots in the two cell indexes.
const BYTES_PER_TRIANGLE = 200
// The fewest points of a larger cloud that the vertex colours are taken from.
const MIN_COLOUR_POINTS = 8_000_000

/** The full-resolution grid of a DEM record: of a DEM built in blocks, its file's. */
export function terrainGridOf(dem) {
  return {
    width: dem.fullWidth ?? dem.width,
    height: dem.fullHeight ?? dem.height,
    gsd: dem.fullGsd ?? dem.gsd,
    originX: dem.originX,
    originY: dem.originY,
  }
}

/** The grid of cells `factor` DEM cells a side, from the same corner. */
export const coarseGrid = (grid, factor) => ({
  ...grid,
  width: Math.ceil(grid.width / factor),
  height: Math.ceil(grid.height / factor),
  gsd: grid.gsd * factor,
})

// The root squares over a grid, and their vertices.
function layoutOf(width, height, block) {
  const nx = Math.max(1, Math.ceil((width - 1) / block))
  const ny = Math.max(1, Math.ceil((height - 1) / block))
  return { block, nx, ny, gw: nx * block + 1, gh: ny * block + 1 }
}

/** What a run holds at its peak, besides what the page holds already. `colourBytes`: of
 *  the points copied for the vertex colours. `copied`: the DEM is a plane in memory, of
 *  which the worker gets a copy (else its blocks are decoded from its file, twice the size
 *  of what is read). */
export function terrainMeshBytes(
  grid,
  factor,
  { maxTriangles, colourBytes = 0, copied = false, block = TERRAIN_BLOCK },
) {
  const coarse = coarseGrid(grid, factor)
  const { gw, gh } = layoutOf(coarse.width, coarse.height, block)
  const read = copied ? 5 * grid.width * grid.height : 8 * (block * factor + 1) * grid.width
  // No more than two a cell of the DEM.
  const triangles = Math.min(maxTriangles, 2 * coarse.width * coarse.height)
  return BYTES_PER_VERTEX * gw * gh + read + 4 * (block + 1) * gw + BYTES_PER_TRIANGLE * triangles + colourBytes
}

/**
 * The finest cell size whose mesh fits `availableBytes`, and how thin the cloud of the
 * vertex colours is taken: they get what the mesh leaves, but no fewer than
 * MIN_COLOUR_POINTS points. `cloudPoints`, `pointBytes`: of that cloud (0: no colours).
 * → planWithReductions' result, its plans { factor, bytes, colourStride } (every n-th
 * point of the cloud).
 */
export function planTerrainMesh(grid, availableBytes, { cloudPoints = 0, pointBytes = 15, ...options }) {
  const least = Math.min(cloudPoints, MIN_COLOUR_POINTS)
  const [same, ...reduced] = TERRAIN_FACTORS.map((factor) => () => ({
    factor,
    bytes: terrainMeshBytes(grid, factor, { ...options, colourBytes: least * pointBytes }),
  }))
  const found = planWithReductions(availableBytes, { same: [same], reduced })
  if (!found.ok) return found
  const spare = availableBytes - found.plan.bytes
  const points = Math.min(cloudPoints, least + Math.floor(spare / pointBytes))
  const colourStride = points ? Math.ceil(cloudPoints / points) : 1
  const thinned = Math.ceil(cloudPoints / colourStride)
  return { ...found, plan: { ...found.plan, colourStride, bytes: found.plan.bytes + (thinned - least) * pointBytes } }
}

/** The size of a DEM cell in the unit of the heights: `toSfm` is the frame's, whose unit
 *  of the plane need not be that of its heights. */
export function cellInHeightUnits(toSfm, grid) {
  const x = grid.originX + (grid.width * grid.gsd) / 2,
    y = grid.originY - (grid.height * grid.gsd) / 2
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
  const at = toSfm([x, y, 0])
  return dist(toSfm([x + grid.gsd, y, 0]), at) / dist(toSfm([x, y, 1]), at)
}

// One row of root squares at the mesh's cell size: (block + 1) rows of `gw` heights, NaN
// where there is none. A coarse cell is the mean of its DEM cells with a height, when at
// least half of those inside the DEM have one.
async function readBand({ read, width, height }, factor, layout, ty, out) {
  const { block, gw } = layout
  const row0 = ty * block * factor
  const rows = Math.max(0, Math.min((block + 1) * factor, height - row0))
  out.fill(NaN)
  if (!rows) return out
  const fine = await read(row0, rows)
  if (factor === 1) {
    for (let y = 0; y < rows; y++) out.set(fine.subarray(y * width, (y + 1) * width), y * gw)
    return out
  }
  for (let y = 0; y * factor < rows; y++)
    for (let x = 0; x * factor < width; x++) {
      let sum = 0,
        n = 0,
        inside = 0
      for (let v = y * factor; v < Math.min(rows, (y + 1) * factor); v++)
        for (let u = x * factor; u < Math.min(width, (x + 1) * factor); u++) {
          const z = fine[v * width + u]
          inside++
          if (z === z) {
            sum += z
            n++
          }
        }
      if (n && 2 * n >= inside) out[y * gw + x] = sum / n
    }
  return out
}

// The largest distance in height between the plane of the triangle (a, b, c) and the
// cells it covers: Infinity when it covers cells and holes, 0 when holes alone. The
// corners are integers, each side along an axis or a diagonal.
function triangleError(h, stride, base, ax, ay, bx, by, cx, cy) {
  const za = h[base + ay * stride + ax]
  const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
  const zb = h[base + by * stride + bx] - za,
    zc = h[base + cy * stride + cx] - za
  const gx = (zb * (cy - ay) - zc * (by - ay)) / det,
    gy = (zc * (bx - ax) - zb * (cx - ax)) / det
  const yLo = Math.min(ay, by, cy),
    yHi = Math.max(ay, by, cy),
    xLo = Math.min(ax, bx, cx),
    xHi = Math.max(ax, bx, cx)
  let max = 0,
    cells = 0,
    holes = 0
  for (let y = yLo; y <= yHi; y++) {
    let lo = xLo,
      hi = xHi
    // Each side bounds the row on one side (the corners turn the same way).
    if (by !== ay) {
      const x = ax + ((bx - ax) / (by - ay)) * (y - ay)
      if (by > ay) hi = Math.min(hi, x)
      else lo = Math.max(lo, x)
    }
    if (cy !== by) {
      const x = bx + ((cx - bx) / (cy - by)) * (y - by)
      if (cy > by) hi = Math.min(hi, x)
      else lo = Math.max(lo, x)
    }
    if (ay !== cy) {
      const x = cx + ((ax - cx) / (ay - cy)) * (y - cy)
      if (ay > cy) hi = Math.min(hi, x)
      else lo = Math.max(lo, x)
    }
    const row = base + y * stride
    for (let x = lo; x <= hi; x++) {
      const z = h[row + x]
      if (z !== z) {
        holes++
        continue
      }
      cells++
      const d = Math.abs(z - (za + gx * (x - ax) + gy * (y - ay)))
      if (d > max) max = d
    }
  }
  if (!cells) return 0
  return holes ? Infinity : max
}

// The two halves of the root square (tx, ty), from its corner: visit(ax, ay, bx, by, cx,
// cy), hypotenuse a–b. The diagonals alternate, as they do below the squares.
function roots(tx, ty, size, visit) {
  if ((tx + ty) % 2 === 0) {
    visit(0, 0, size, size, 0, size)
    visit(size, size, 0, 0, size, 0)
  } else {
    visit(0, size, size, 0, size, size)
    visit(size, 0, 0, size, 0, 0)
  }
}

// A triangle is split where its hypotenuse has a cell in its middle.
const splittable = (ax, ay, bx, by) => ((ax + bx) & 1) === 0 && ((ay + by) & 1) === 0

// The errors of every triangle of one row of root squares, kept at the middle of its
// hypotenuse (the larger of the two triangles there).
function bandErrors(band, layout, ty, errors) {
  const { block, nx, gw } = layout
  const offset = ty * block * gw
  for (let tx = 0; tx < nx; tx++) {
    const base = tx * block
    const visit = (ax, ay, bx, by, cx, cy) => {
      if (!splittable(ax, ay, bx, by)) return
      const mx = (ax + bx) >> 1,
        my = (ay + by) >> 1
      const error = triangleError(band, gw, base, ax, ay, bx, by, cx, cy)
      const at = offset + base + my * gw + mx
      if (error > errors[at]) errors[at] = error
      visit(cx, cy, ax, ay, mx, my)
      visit(bx, by, cx, cy, mx, my)
    }
    roots(tx, ty, block, visit)
  }
}

// Each vertex takes the largest error below it, level by level from the finest: the
// middles of the horizontal and vertical hypotenuses of length 2s, whose triangles split
// at the centres of the squares of side s, then the centres of the squares of side 2s,
// whose triangles split at those middles.
function saturate(errors, { block, gw, gh }) {
  const raise = (at, x, y) => {
    if (x < 0 || y < 0 || x >= gw || y >= gh) return
    const e = errors[y * gw + x]
    if (e > errors[at]) errors[at] = e
  }
  for (let s = 1; s < block; s *= 2) {
    const h = s / 2
    if (s > 1)
      for (let y = 0; y < gh; y += s)
        for (let x = (y / s) % 2 ? 0 : s; x < gw; x += 2 * s) {
          const at = y * gw + x
          raise(at, x - h, y - h)
          raise(at, x + h, y - h)
          raise(at, x - h, y + h)
          raise(at, x + h, y + h)
        }
    for (let y = s; y < gh; y += 2 * s)
      for (let x = s; x < gw; x += 2 * s) {
        const at = y * gw + x
        raise(at, x - s, y)
        raise(at, x + s, y)
        raise(at, x, y - s)
        raise(at, x, y + s)
      }
  }
}

// The triangles of the mesh with the bound `bound` in the root square (tx, ty), in grid
// vertex numbers (a, b, c). `keep` returns false to stop.
function walk({ errors, valid, layout }, tx, ty, bound, keep) {
  const { block, gw } = layout
  const corner = ty * block * gw + tx * block
  let going = true
  const visit = (ax, ay, bx, by, cx, cy) => {
    if (!going) return
    if (splittable(ax, ay, bx, by)) {
      const mx = (ax + bx) >> 1,
        my = (ay + by) >> 1
      if (errors[corner + my * gw + mx] > bound) {
        visit(cx, cy, ax, ay, mx, my)
        visit(bx, by, cx, cy, mx, my)
        return
      }
    }
    const a = corner + ay * gw + ax,
      b = corner + by * gw + bx,
      c = corner + cy * gw + cx
    if (valid[a] && valid[b] && valid[c]) going = keep(a, b, c) !== false
  }
  roots(tx, ty, block, visit)
}

// The number of triangles with the bound `bound`, counted no further than past `limit`.
function countTriangles(mesh, bound, limit) {
  const { nx, ny } = mesh.layout
  let n = 0
  for (let ty = 0; ty < ny && n <= limit; ty++)
    for (let tx = 0; tx < nx && n <= limit; tx++) walk(mesh, tx, ty, bound, () => ++n <= limit)
  return n
}

// The smallest bound, from `asked`, whose mesh has at most `limit` triangles, or null when
// it has to be raised and the outlines of the holes alone take more than HOLE_SHARE of
// them. → { bound, count, least }: `least`, where the bound was raised, the triangles no
// bound goes below.
function boundWithin(mesh, asked, range, limit) {
  let count = countTriangles(mesh, asked, limit)
  if (count <= limit) return { bound: asked, count, least: null }
  let lo = asked,
    hi = Math.max(range, asked) * 2 + 1
  const least = (count = countTriangles(mesh, hi, limit))
  if (count > HOLE_SHARE * limit) return null
  while (hi - lo > 1e-3 * hi) {
    const mid = (lo + hi) / 2
    const n = countTriangles(mesh, mid, limit)
    if (n <= limit) {
      hi = mid
      count = n
    } else lo = mid
  }
  return { bound: hi, count, least }
}

/**
 * Triangulate a height grid.
 * @param {{ width: number, height: number, read: (row: number, rows: number) =>
 *   Float32Array | Promise<Float32Array> }} dem `read`: `rows` whole rows from `row`, NaN
 *   where there is no height
 * @param {object} options
 * @param {number} options.maxError the largest height difference to the cells, in the
 *   unit of the heights
 * @param {number} options.maxTriangles the error is raised until the mesh has no more
 * @param {number} [options.factor] DEM cells a side of one cell of the mesh
 * @returns {Promise<{ tooMany: true } | { vertices: Float64Array, idx: Uint32Array,
 *   nVerts: number, count: number, maxError: number, leastTriangles: number | null }>}
 *   `vertices`: (column, row, height)
 *   on the grid of cells `factor` DEM cells a side; triangles turn counter-clockwise seen
 *   from above (rows run south). `maxError`: the bound used. `leastTriangles`: where it was
 *   raised, how many triangles the outlines of the holes take whatever the bound. `tooMany`:
 *   the bound would have to be raised and they take most of `maxTriangles`.
 */
export async function triangulateTerrain(
  dem,
  { maxError, maxTriangles, factor = 1, block = TERRAIN_BLOCK, onProgress = () => {} },
) {
  const width = Math.ceil(dem.width / factor),
    height = Math.ceil(dem.height / factor)
  const layout = layoutOf(width, height, block)
  const { nx, ny, gw, gh } = layout
  const errors = new Float32Array(gw * gh),
    valid = new Uint8Array(gw * gh),
    band = new Float32Array((block + 1) * gw)
  let zMin = Infinity,
    zMax = -Infinity
  for (let ty = 0; ty < ny; ty++) {
    await readBand(dem, factor, layout, ty, band)
    for (let i = 0; i < band.length; i++) {
      const z = band[i]
      if (z !== z) continue
      valid[ty * block * gw + i] = 1
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
    bandErrors(band, layout, ty, errors)
    onProgress((0.8 * (ty + 1)) / ny)
  }
  saturate(errors, layout)

  const mesh = { errors, valid, layout }
  const within = boundWithin(mesh, maxError, zMax >= zMin ? zMax - zMin : 0, maxTriangles)
  if (!within) return { tooMany: true }
  const { bound, count, least } = within

  const idx = new Uint32Array(3 * count)
  const ids = createCellIndex(count)
  const vertices = []
  let t = 0
  for (let ty = 0; ty < ny; ty++) {
    await readBand(dem, factor, layout, ty, band)
    const first = ty * block * gw
    const vertex = (v) => {
      let id = ids.get(v, -1)
      if (id < 0) {
        id = vertices.length / 3
        ids.set(v, id)
        vertices.push(v % gw, Math.floor(v / gw), band[v - first])
      }
      return id
    }
    for (let tx = 0; tx < nx; tx++)
      walk(mesh, tx, ty, bound, (a, b, c) => {
        idx[t++] = vertex(a)
        idx[t++] = vertex(c)
        idx[t++] = vertex(b)
      })
    onProgress(0.8 + (0.2 * (ty + 1)) / ny)
  }
  const nVerts = vertices.length / 3
  return { vertices: Float64Array.from(vertices), idx, nVerts, count, maxError: bound, leastTriangles: least }
}
