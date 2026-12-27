// The terrain mesh: a 2.5D triangulation of a DEM within a height error. Pure.
//
// Right-triangulated irregular network (Evans, Kirkpatrick & Townsend 2001): a right
// isosceles triangle is split at the middle of its hypotenuse, so flat ground keeps large
// triangles and rough ground gets small ones. The vertices are DEM cell centres.
//
// A triangle is split while a cell it covers, not only the midpoint's, is farther than the
// error asked from its plane, so the bound holds for each cell. Where that takes more
// triangles than the limit, they go where the squared distances past the error, summed over
// the cells, are largest: one cell far off weighs less than a slope of cells a little off,
// and the mesh says what it keeps (its largest error, the 95th percentile and the share of
// the cells within the error asked). A vertex's value is the largest of the triangles it
// would split and of the vertices below it in the hierarchy: splitting where it passes the
// threshold then never leaves a crack, between triangles or between the blocks the DEM is
// read in.
//
// A triangle may end in a hole, or leave cells out beside one, as far as the position
// tolerance: within it, holes get heights that only serve as corners. A triangle that
// covers both cells farther from every hole and holes past the tolerance is split, down to
// the cells if it has to be.
//
// The DEM is read one row of blocks at a time. Beside it the run holds 5 bytes a cell (the
// vertex values and which cells have a height), and nothing depends on timing or on the
// number of workers.

import { createCellIndex } from './cellIndex.js'
import { closeHolesBytes } from './terrainHoles.js'
import { planWithReductions } from '../memLedger.js'

/** Side of the root squares in cells, a power of two: the largest triangle of a mesh. */
export const TERRAIN_BLOCK = 512
/** The cell sizes tried, in DEM cells a side: 1 is the DEM itself. */
export const TERRAIN_FACTORS = [1, 2, 4, 8, 16, 32, 64]
// The most of the triangle limit that the outlines of the holes may take where the limit
// keeps cells past the error: with more, too few triangles are left for the surface, and
// larger cells are meshed.
const HOLE_SHARE = 0.75
// The errors and validity of a vertex.
const BYTES_PER_VERTEX = 5
// What a cell of a row of blocks is: it has a height in the DEM, and that height is farther
// than the position tolerance from every hole, so the mesh has to cover it.
const DATA = 1,
  DEEP = 2
// Set on a vertex of a height whose distance to the mesh has been taken.
const COUNTED = 2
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
  { maxTriangles, colourBytes = 0, copied = false, holeCells = 0, block = TERRAIN_BLOCK },
) {
  const coarse = coarseGrid(grid, factor)
  const { gw, gh } = layoutOf(coarse.width, coarse.height, block)
  const read = copied ? 5 * grid.width * grid.height : 8 * (block * factor + 1) * grid.width
  // No more than two a cell of the DEM.
  const triangles = Math.min(maxTriangles, 2 * coarse.width * coarse.height)
  const mesh = BYTES_PER_VERTEX * gw * gh + read + 4 * (block + 1) * gw + BYTES_PER_TRIANGLE * triangles
  // The holes are closed before the mesh is made, beside the DEM's copy alone.
  const holes = closeHolesBytes(grid, holeCells) + (copied ? read : 0)
  return Math.max(mesh, holes) + colourBytes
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

// Rows `row0` to `row0 + rows` of the grid at the mesh's cell size into `out` (`gw` a
// row), NaN where there is no height or no grid. A coarse cell is the mean of its DEM cells
// with a height, when at least half of those inside the DEM have one.
async function readRows({ read, width, height }, factor, gw, row0, rows, out) {
  out.fill(NaN)
  const first = Math.max(0, row0) * factor,
    last = Math.min(height, (row0 + rows) * factor)
  if (last <= first) return
  const fine = await read(first, last - first)
  for (let y = first / factor; y * factor < last; y++) {
    const at = (y - row0) * gw
    if (factor === 1) {
      out.set(fine.subarray((y - first) * width, (y - first + 1) * width), at)
      continue
    }
    for (let x = 0; x * factor < width; x++) {
      let sum = 0,
        n = 0,
        inside = 0
      for (let v = y * factor; v < Math.min(last, (y + 1) * factor); v++)
        for (let u = x * factor; u < Math.min(width, (x + 1) * factor); u++) {
          const z = fine[(v - first) * width + u]
          inside++
          if (z === z) {
            sum += z
            n++
          }
        }
      if (n && 2 * n >= inside) out[at + x] = sum / n
    }
  }
}

// The cells within `reach` (in both directions) of a hole of the grid: the cells of the
// grid (`inside`) without a height.
function nearHoles(z, gw, inside, reach) {
  const rows = z.length / gw
  const along = new Uint8Array(z.length),
    near = new Uint8Array(z.length)
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < gw; x++) {
      if (z[y * gw + x] === z[y * gw + x] || !inside(x, y)) continue
      along.fill(1, y * gw + Math.max(0, x - reach), y * gw + Math.min(gw, x + reach + 1))
    }
  for (let i = 0; i < z.length; i++)
    if (along[i])
      for (let k = -reach; k <= reach; k++) {
        const j = i + k * gw
        if (j >= 0 && j < z.length) near[j] = 1
      }
  return near
}

// Heights for the cells without one that lie within `reach` of one that has: ring by ring,
// each the mean of its neighbours of the rings before.
function extendHeights(z, gw, inside, reach) {
  const rows = z.length / gw
  for (let ring = 0; ring < reach; ring++) {
    const next = []
    for (let y = 0; y < rows; y++)
      for (let x = 0; x < gw; x++) {
        if (z[y * gw + x] === z[y * gw + x] || !inside(x, y)) continue
        let sum = 0,
          n = 0
        for (let v = Math.max(0, y - 1); v <= Math.min(rows - 1, y + 1); v++)
          for (let u = Math.max(0, x - 1); u <= Math.min(gw - 1, x + 1); u++) {
            const near = z[v * gw + u]
            if (near === near) {
              sum += near
              n++
            }
          }
        if (n) next.push(y * gw + x, sum / n)
      }
    for (let i = 0; i < next.length; i += 2) z[next[i]] = next[i + 1]
  }
}

// One row of root squares at the mesh's cell size, (block + 1) rows of `gw`: into `band`
// its heights, NaN where the mesh has none, and into `kinds` what each cell is. Within
// `tolerance` cells of a height, a hole gets one too, so that a triangle may end there.
async function readBand(dem, factor, layout, ty, tolerance, band, kinds) {
  const { block, gw } = layout
  const row0 = ty * block - tolerance,
    rows = block + 1 + 2 * tolerance
  const z = tolerance ? new Float32Array(rows * gw) : band
  await readRows(dem, factor, gw, row0, rows, z)
  const width = Math.ceil(dem.width / factor),
    height = Math.ceil(dem.height / factor)
  const inside = (x, y) => x < width && row0 + y >= 0 && row0 + y < height
  const near = tolerance ? nearHoles(z, gw, inside, tolerance) : null
  const first = tolerance * gw
  for (let i = 0; i < kinds.length; i++) {
    const v = z[first + i]
    kinds[i] = v === v ? (near?.[first + i] ? DATA : DATA | DEEP) : 0
  }
  if (!tolerance) return
  extendHeights(z, gw, inside, tolerance)
  band.set(z.subarray(first, first + band.length))
}

// Each row of the cells the triangle (a, b, c) covers: visit(y, from, to). The corners are
// integers, each side along an axis or a diagonal, and turn the same way for all.
function eachRow(ax, ay, bx, by, cx, cy, visit) {
  const yHi = Math.max(ay, by, cy),
    xLo = Math.min(ax, bx, cx),
    xHi = Math.max(ax, bx, cx)
  for (let y = Math.min(ay, by, cy); y <= yHi; y++) {
    let lo = xLo,
      hi = xHi
    // Each side bounds the row on one side.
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
    visit(y, lo, hi)
  }
}

// The plane of the triangle over its corners' heights in `h`: { za, gx, gy, sides }, z =
// za + gx (x − ax) + gy (y − ay). `sides` is NaN when a corner has no height.
function planeOf(h, stride, base, ax, ay, bx, by, cx, cy) {
  const za = h[base + ay * stride + ax],
    zb = h[base + by * stride + bx] - za,
    zc = h[base + cy * stride + cx] - za
  const det = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay)
  return {
    za,
    gx: (zb * (cy - ay) - zc * (by - ay)) / det,
    gy: (zc * (bx - ax) - zb * (cx - ax)) / det,
    sides: zb + zc,
  }
}

// What splitting the triangle (a, b, c) is worth: the squares of the distances past
// `error` between its plane and the cells of the DEM it covers, summed; 0 when all are
// within it. Infinity, so that it is split, when it covers both cells the mesh has to
// cover and cells it must not (those without a height here), or would be kept over the
// latter; 0 when it can be left out, as a corner of it has no height.
function triangleExcess(h, kinds, stride, base, error, ax, ay, bx, by, cx, cy) {
  const { za, gx, gy, sides } = planeOf(h, stride, base, ax, ay, bx, by, cx, cy)
  let sum = 0,
    deep = 0,
    holes = 0
  eachRow(ax, ay, bx, by, cx, cy, (y, lo, hi) => {
    const row = base + y * stride
    for (let x = lo; x <= hi; x++) {
      const z = h[row + x]
      if (z !== z) {
        holes++
        continue
      }
      const kind = kinds[row + x]
      if (!kind) continue
      deep |= kind & DEEP
      const past = Math.abs(z - (za + gx * (x - ax) + gy * (y - ay))) - error
      if (past > 0) sum += past * past
    }
  })
  if (!holes) return sum
  return deep || sides === sides ? Infinity : 0
}

// How far the cells are from the mesh: their largest distance, the 95th percentile (to
// 1 %) and the share within `error`. `add` takes one cell's distance.
function distances(error) {
  // 200 bins a decade from 1e-6, the first for all below.
  const bins = new Float64Array(2400)
  let n = 0,
    within = 0,
    max = 0
  return {
    add(d) {
      bins[d > 1e-6 ? Math.min(bins.length - 1, Math.ceil(200 * (Math.log10(d) + 6))) : 0]++
      n++
      // The heights are single precision.
      if (d <= error * (1 + 1e-6)) within++
      if (d > max) max = d
    },
    result() {
      let k = 0
      for (let below = bins[0]; k < bins.length - 1 && below < 0.95 * n; below += bins[++k]);
      return { max, p95: Math.min(max, 10 ** (k / 200 - 6)), within: n ? within / n : 1 }
    },
  }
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

// The worth of splitting every triangle of one row of root squares, kept at the middle of
// its hypotenuse (the larger of the two triangles there).
function bandExcess(band, kinds, error, layout, ty, excess) {
  const { block, nx, gw } = layout
  const offset = ty * block * gw
  for (let tx = 0; tx < nx; tx++) {
    const base = tx * block
    const visit = (ax, ay, bx, by, cx, cy) => {
      if (!splittable(ax, ay, bx, by)) return
      const mx = (ax + bx) >> 1,
        my = (ay + by) >> 1
      const worth = triangleExcess(band, kinds, gw, base, error, ax, ay, bx, by, cx, cy)
      const at = offset + base + my * gw + mx
      if (worth > excess[at]) excess[at] = worth
      visit(cx, cy, ax, ay, mx, my)
      visit(bx, by, cx, cy, mx, my)
    }
    roots(tx, ty, block, visit)
  }
}

// Each vertex takes the largest value below it, level by level from the finest: the
// middles of the horizontal and vertical hypotenuses of length 2s, whose triangles split
// at the centres of the squares of side s, then the centres of the squares of side 2s,
// whose triangles split at those middles.
function saturate(excess, { block, gw, gh }) {
  const raise = (at, x, y) => {
    if (x < 0 || y < 0 || x >= gw || y >= gh) return
    const e = excess[y * gw + x]
    if (e > excess[at]) excess[at] = e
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

// The triangles of the mesh that splits where a vertex is worth more than `threshold`, in
// the root square (tx, ty), in grid vertex numbers (a, b, c). `keep` returns false to stop.
function walk({ excess, valid, layout }, tx, ty, threshold, keep) {
  const { block, gw } = layout
  const corner = ty * block * gw + tx * block
  let going = true
  const visit = (ax, ay, bx, by, cx, cy) => {
    if (!going) return
    if (splittable(ax, ay, bx, by)) {
      const mx = (ax + bx) >> 1,
        my = (ay + by) >> 1
      if (excess[corner + my * gw + mx] > threshold) {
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

// The number of triangles with `threshold`, counted no further than past `limit`.
function countTriangles(mesh, threshold, limit) {
  const { nx, ny } = mesh.layout
  let n = 0
  for (let ty = 0; ty < ny && n <= limit; ty++)
    for (let tx = 0; tx < nx && n <= limit; tx++) walk(mesh, tx, ty, threshold, () => ++n <= limit)
  return n
}

// The lowest threshold whose mesh has at most `limit` triangles, 0 (every cell within the
// error) where that has no more, or null when it has to be raised and the outlines of the
// holes alone take more than HOLE_SHARE of the limit. `most`: no vertex is worth more but
// those the holes split. → { threshold, count, least }: `least`, where the threshold was
// raised, the triangles no threshold goes below.
function thresholdWithin(mesh, most, limit) {
  let count = countTriangles(mesh, 0, limit)
  if (count <= limit) return { threshold: 0, count, least: null }
  const least = (count = countTriangles(mesh, most, limit))
  if (least > HOLE_SHARE * limit) return null
  let lo = 1e-12,
    hi = most
  while (hi > 1.002 * lo) {
    const mid = Math.sqrt(lo * hi)
    const n = countTriangles(mesh, mid, limit)
    if (n <= limit) {
      hi = mid
      count = n
    } else lo = mid
  }
  return { threshold: hi, count, least }
}

/**
 * Triangulate a height grid.
 * @param {{ width: number, height: number, read: (row: number, rows: number) =>
 *   Float32Array | Promise<Float32Array> }} dem `read`: `rows` whole rows from `row`, NaN
 *   where there is no height
 * @param {object} options
 * @param {number} options.maxError the height difference to the cells to keep within, in
 *   the unit of the heights
 * @param {number} options.maxTriangles where that takes more, the mesh has no more
 * @param {number} [options.factor] DEM cells a side of one cell of the mesh
 * @param {number} [options.tolerance] the position tolerance, in cells of the mesh: the
 *   outline of a hole may cover it, or leave out cells with a height, this far
 * @returns {Promise<{ tooMany: true } | { vertices: Float64Array, idx: Uint32Array,
 *   nVerts: number, count: number, error: { max: number, p95: number, within: number },
 *   leastTriangles: number | null }>} `vertices`: (column, row, height) on the grid of cells
 *   `factor` DEM cells a side; triangles turn counter-clockwise seen from above (rows run
 *   south). `error`: how far the cells with a height that the mesh covers are from it.
 *   `leastTriangles`: where the triangle limit kept cells past `maxError`, how many
 *   triangles the outlines of the holes take whatever it is. `tooMany`: the limit binds
 *   and they take most of it.
 */
export async function triangulateTerrain(
  dem,
  { maxError, maxTriangles, factor = 1, tolerance = 0, block = TERRAIN_BLOCK, onProgress = () => {} },
) {
  const width = Math.ceil(dem.width / factor),
    height = Math.ceil(dem.height / factor)
  const layout = layoutOf(width, height, block)
  const { nx, ny, gw, gh } = layout
  const excess = new Float32Array(gw * gh),
    valid = new Uint8Array(gw * gh),
    band = new Float32Array((block + 1) * gw),
    kinds = new Uint8Array(band.length)
  let zMin = Infinity,
    zMax = -Infinity
  for (let ty = 0; ty < ny; ty++) {
    await readBand(dem, factor, layout, ty, tolerance, band, kinds)
    for (let i = 0; i < band.length; i++) {
      const z = band[i]
      if (z !== z) continue
      valid[ty * block * gw + i] = 1
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
    bandExcess(band, kinds, maxError, layout, ty, excess)
    onProgress((0.8 * (ty + 1)) / ny)
  }
  saturate(excess, layout)

  const mesh = { excess, valid, layout }
  const range = zMax >= zMin ? zMax - zMin : 0
  const within = thresholdWithin(mesh, range ** 2 * (block + 1) ** 2 + 1, maxTriangles)
  if (!within) return { tooMany: true }
  const { threshold, count, least } = within

  const idx = new Uint32Array(3 * count)
  const ids = createCellIndex(count)
  const vertices = []
  const error = distances(maxError)
  let t = 0
  for (let ty = 0; ty < ny; ty++) {
    await readBand(dem, factor, layout, ty, tolerance, band, kinds)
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
    // The cells under a triangle, each counted once (a bit of `valid`).
    const measure = (a, b, c) => {
      const i = a - first,
        j = b - first,
        k = c - first
      const ax = i % gw,
        ay = (i - ax) / gw,
        bx = j % gw,
        by = (j - bx) / gw,
        cx = k % gw,
        cy = (k - cx) / gw
      const { za, gx, gy } = planeOf(band, gw, 0, ax, ay, bx, by, cx, cy)
      eachRow(ax, ay, bx, by, cx, cy, (y, lo, hi) => {
        for (let i = y * gw + lo, x = lo; x <= hi; x++, i++) {
          if (!kinds[i] || valid[first + i] & COUNTED) continue
          valid[first + i] |= COUNTED
          error.add(Math.abs(band[i] - (za + gx * (x - ax) + gy * (y - ay))))
        }
      })
    }
    for (let tx = 0; tx < nx; tx++)
      walk(mesh, tx, ty, threshold, (a, b, c) => {
        idx[t++] = vertex(a)
        idx[t++] = vertex(c)
        idx[t++] = vertex(b)
        measure(a, b, c)
      })
    onProgress(0.8 + (0.2 * (ty + 1)) / ny)
  }
  const nVerts = vertices.length / 3
  return { vertices: Float64Array.from(vertices), idx, nVerts, count, error: error.result(), leastTriangles: least }
}
