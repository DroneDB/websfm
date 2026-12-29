// DEM (Digital Elevation / Surface Model) rasterisation — pure, no
// Vue/Pinia/OPFS/DOM. Turns a point set already expressed in a projection frame
// (x,y = ground plane, z = height; see projection.js / georef.js) into a regular
// height grid.
//
// The grid is a top-left-origin raster (row 0 = max-Y / north), so it drops
// straight into an ImageData/GeoTIFF without a flip. Each cell aggregates the
// heights of the points that fall in it (by default 'surface': the DSM's top
// surface, demSurface.js); empty cells are filled by inverse-distance weighting
// within a small radius, then over the surveyed area (demArea.js), and otherwise
// left as NaN (nodata).

import { requestedGsd as requestedGsdFor } from './rasterSize.js'
import { DEM_DEFAULTS, DEM_SCENE_AUTO } from '../defaults.user.js'
import { MAX_FLOAT64_XYZ_POINTS, posChunks, tooManyPointsMessage } from '../bufferLimit.js'
import { DEFAULT_BUDGET_BYTES } from '../dense/memBudget.js'
import { sharedArray, isSharedArray } from '../bigArray.js'
import { userError } from '../i18n/msg.js'
import { memoryRefusal } from '../memLedger.js'
import { surfaceCells, takeSurface, repairSurface, SURFACE_REACH, SURFACE_REPAIR_BYTES_PER_CELL } from './demSurface.js'
import { completeSurface, AREA_BYTES_PER_CELL, FILL_BYTES_PER_EMPTY_CELL } from './demArea.js'

// Grid coordinates for a cell centre: pixel (col,row) → frame (x,y).
export function cellCenter(grid, col, row) {
  return [grid.originX + (col + 0.5) * grid.gsd, grid.originY - (row + 0.5) * grid.gsd]
}

// Suggest a ground sample distance (frame units/px) that lands roughly one point
// per cell: gsd ≈ √(bboxArea / n). Returns 0 for degenerate input.
export function suggestGsd(points) {
  if (points.length < 2) return 0
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
  }
  const area = (maxX - minX) * (maxY - minY)
  if (!(area > 0)) return 0
  return Math.sqrt(area / points.length)
}

// Bytes a staged point costs: one Float64 xyz.
export const DEM_STAGE_BYTES_PER_POINT = 24
// And what binning it by block adds in rasterizeDemBlocks: an Int32 block, a Uint32 order.
export const DEM_BIN_BYTES_PER_POINT = 8

// What 'auto' stands for in a project of `sceneType`.
const demScene = (sceneType) => DEM_SCENE_AUTO[sceneType] ?? DEM_SCENE_AUTO.aerial

// The aggregate of the grid's own functions where a caller names none.
const AGGREGATE = demScene().aggregate

/** The aggregate a DEM takes, 'auto' resolved by the project's scene type: the top surface
 *  is the DSM's. A grid of some classes only (the ground of a DTM, a canopy) takes the
 *  median of its points. */
export function demAggregate({ aggregate = DEM_DEFAULTS.aggregate, points = 'all', sceneType } = {}) {
  const asked = aggregate === 'auto' ? demScene(sceneType).aggregate : aggregate
  return asked === 'surface' && points !== 'all' ? 'median' : asked
}

/** Whether a DEM's settings fill the surveyed area ('on', 'off', or 'auto' by the scene
 *  type): a DSM's, unless its gaps are to be kept (fill method None). */
export function demFillsArea({ points = 'all', fillArea = DEM_DEFAULTS.fillArea, fillMethod, sceneType } = {}) {
  const fill = fillArea === 'auto' ? demScene(sceneType).fillArea : fillArea
  return points === 'all' && fill === 'on' && fillMethod !== 'none'
}

// The aggregates that sort the heights of each cell.
const sorts = (aggregate) => aggregate === 'median' || aggregate === 'surface'

/** The halo, in cells, a block of a tiled DEM is made with: what its core reads of the
 *  cells around it. */
export function demHalo({ aggregate = AGGREGATE, fillMethod = 'idw', fillRadius = 2 } = {}) {
  return (fillMethod !== 'none' ? Math.max(0, fillRadius) : 0) + (aggregate === 'surface' ? SURFACE_REACH : 0)
}

// Grid planes (data, measured, mask, the mean path's sum and count) ≈ 24 B a cell; an
// aggregate that sorts adds a table of the cells and one Float64 a point, and the top
// surface its repairs.
const windowBytes = (cells, points, aggregate) =>
  cells * 24 +
  (sorts(aggregate) ? cells * 4 + points * 8 : 0) +
  (aggregate === 'surface' ? cells * SURFACE_REPAIR_BYTES_PER_CELL : 0)

/** What filling a surveyed area of `cells` cells holds, `empty` of them to fill (all,
 *  where they were not counted). */
export const demAreaBytes = (cells, empty = cells) => cells * AREA_BYTES_PER_CELL + empty * FILL_BYTES_PER_EMPTY_CELL

/**
 * The cells of a grid that a fill has to make: those no point of `bounds` falls in, and
 * with `covers(x, y)` only those inside it. `pos` one buffer or chunks, `count` points.
 */
export function emptyCells(pos, count, geom, { bounds = null, covers = null } = {}) {
  const { width, height, gsd, originX, originY } = geom
  const { chunks } = posChunks(pos)
  const held = new Uint32Array(Math.ceil((width * height) / 32)) // one bit a cell
  for (let ci = 0, left = count; left > 0 && ci < chunks.length; ci++) {
    const c = chunks[ci],
      m = Math.min(left, c.length / 3)
    for (let j = 0; j < 3 * m; j += 3) {
      const x = c[j],
        y = c[j + 1]
      if (bounds && !(x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY)) continue
      const col = Math.floor((x - originX) / gsd),
        row = Math.floor((originY - y) / gsd)
      if (!(col >= 0 && row >= 0 && col < width && row < height)) continue
      const i = row * width + col
      held[i >>> 5] |= 1 << (i & 31)
    }
    left -= m
  }
  let empty = 0
  for (let row = 0; row < height; row++) {
    const y = originY - (row + 0.5) * gsd
    for (let col = 0; col < width; col++) {
      const i = row * width + col
      if (held[i >>> 5] & (1 << (i & 31))) continue
      if (!covers || covers(originX + (col + 0.5) * gsd, y)) empty++
    }
  }
  return empty
}

/** What one block of a DEM in blocks holds while it is made: its window's planes, the
 *  median's figures for its `points`, and its core, sent to the writer (5 B a cell). */
export const demBlockBytes = ({ blockSize, halo = 0, points = 0, aggregate = AGGREGATE }) =>
  windowBytes((blockSize + 2 * halo) ** 2, points, aggregate) + blockSize * blockSize * 5

/**
 * How a grid in one piece is made within `budget`, beside what the caller holds. `fill`
 * is the working memory of the gap fill wanted, `keptFill` that of the fill that stays if
 * the wanted one is dropped (one the user asked for). What gives way first is the fill
 * nobody asked for, then the aggregate: the median or top surface of a cloud too big for
 * its figure per point becomes the mean, which is as unbiased on slopes and needs none
 * (the caller says so before it grids).
 * → { aggregate, filled (the wanted fill is made), needBytes (of that), askedBytes (of
 *     the aggregate and fill asked for) }
 */
export function planDemGrid({ cells, points, budget, aggregate = AGGREGATE, fill = 0, keptFill = fill }) {
  const plans = []
  for (const a of sorts(aggregate) ? [aggregate, 'mean'] : [aggregate])
    for (const [bytes, filled] of fill > keptFill
      ? [
          [fill, true],
          [keptFill, false],
        ]
      : [[fill, true]])
      plans.push({ aggregate: a, filled, needBytes: windowBytes(cells, points, a) + bytes })
  const askedBytes = plans[0].needBytes
  // Nothing fits: the asked aggregate with the fill that stays, which the caller refuses
  // with its figure.
  const none = plans[fill > keptFill ? 1 : 0]
  return { ...(plans.find((p) => p.needBytes <= budget) ?? none), askedBytes }
}

// Copy a cloud's positions into a fresh Float64 buffer the worker can take by
// transfer (the source cloud is never detached), keeping only the points for
// which `inside(x, y, z, i)` holds when it is given (i: the point's index, for a
// per-point attribute test such as ground-only). The buffer is sized to the
// survivors: a count pass runs first, so a region costs no full-cloud copy. All
// of it is ArrayBuffer memory, so it is checked against the device budget, not
// the V8 heap.
//   cloud: { count, pos } — a dense cloud, or a sparse one's SparsePoints pos column
//   shared: the copy in shared memory (core/bigArray.js), for a DEM split over workers
//   own: the cloud's positions are the caller's to give away. Where they are already what
//   the copy would be, they are handed on in its place (the worker writes into them).
// Returns { pos: Float64Array(3·count), count, total }.
export function stageDemPoints(
  cloud,
  { inside = null, budgetBytes = DEFAULT_BUDGET_BYTES, shared = false, own = false } = {},
) {
  const src = cloud.pos
  const total = cloud.count
  const xyz = [0, 0, 0]
  const read = (i) => {
    xyz[0] = src[i * 3]
    xyz[1] = src[i * 3 + 1]
    xyz[2] = src[i * 3 + 2]
  }
  let count = total
  if (inside) {
    count = 0
    for (let i = 0; i < total; i++) {
      read(i)
      if (inside(xyz[0], xyz[1], xyz[2], i)) count++
    }
  }
  const bytes = count * DEM_STAGE_BYTES_PER_POINT
  if (count > MAX_FLOAT64_XYZ_POINTS) {
    throw new Error(
      `${tooManyPointsMessage('The DEM input', count)} A cloud this size builds its DEM from ` +
        'its level-of-detail octree once that exists; or limit the area with Region.',
    )
  }
  if (bytes > budgetBytes) {
    throw userError(memoryRefusal('dem', bytes, budgetBytes, 'dem'))
  }
  if (own && !inside && src instanceof Float64Array && src.length === count * 3 && (!shared || isSharedArray(src)))
    return { pos: src, count, total }
  const pos = shared ? sharedArray(Float64Array, count * 3, { minBytes: 0 }) : new Float64Array(count * 3)
  if (!inside && src) {
    pos.set(src.subarray(0, count * 3))
  } else {
    let o = 0
    for (let i = 0; i < total; i++) {
      read(i)
      if (inside && !inside(xyz[0], xyz[1], xyz[2], i)) continue
      pos[o++] = xyz[0]
      pos[o++] = xyz[1]
      pos[o++] = xyz[2]
    }
  }
  return { pos, count, total }
}

// The first box of coreExtent: each axis's [q, 1−q] quantiles, from a histogram of every
// point and not from a sample picked by position in the list. The edges are bin edges,
// which a quantile needs no finer than this: the density passes work inside them. Where
// far flyers leave the two quantiles in a small part of the range, that part is counted
// once more. The loops have no call for each point: they run over every point.
const QUANTILE_BINS = 1 << 12
const QUANTILE_FINE = 1 / 64

// The finite points' smallest and largest x and y, and how many there are. One pass for
// both axes, as countAxes: the points do not fit a cache.
function xyRange(chunks, count) {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity,
    n = 0
  for (let ci = 0, left = count; left > 0 && ci < chunks.length; ci++) {
    const c = chunks[ci],
      m = Math.min(left, c.length / 3)
    for (let j = 0; j < 3 * m; j += 3) {
      const x = c[j],
        y = c[j + 1]
      if (x - x !== 0 || y - y !== 0) continue // NaN or infinite
      n++
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
    left -= m
  }
  return {
    ranges: [
      { from: x0, to: x1 },
      { from: y0, to: y1 },
    ],
    n,
  }
}

// One pass: the finite points' x in [from, to] of `axes[0]`, and y of `axes[1]`, counted
// into the axis's `bins`, equal parts of the range (the last takes `to`), and how many
// lie below it.
function countAxes(chunks, count, axes) {
  const [ax, ay] = axes
  const last = QUANTILE_BINS - 1
  const xs = QUANTILE_BINS / (ax.to - ax.from),
    ys = QUANTILE_BINS / (ay.to - ay.from)
  let xBelow = 0,
    yBelow = 0
  for (let ci = 0, left = count; left > 0 && ci < chunks.length; ci++) {
    const c = chunks[ci],
      m = Math.min(left, c.length / 3)
    for (let j = 0; j < 3 * m; j += 3) {
      const x = c[j],
        y = c[j + 1]
      if (x - x !== 0 || y - y !== 0) continue
      if (x < ax.from) xBelow++
      else if (x <= ax.to) {
        const b = ((x - ax.from) * xs) | 0
        ax.bins[b < last ? b : last]++
      }
      if (y < ay.from) yBelow++
      else if (y <= ay.to) {
        const b = ((y - ay.from) * ys) | 0
        ay.bins[b < last ? b : last]++
      }
    }
    left -= m
  }
  ax.below = xBelow
  ay.below = yBelow
}

// Narrows the axis's range to the bins of the two ranks. → whether that is fine enough.
function narrowToRanks(axis, ranks) {
  const { bins, below, from, to } = axis
  const binOfRank = (rank) => {
    let seen = below,
      b = 0
    while (b < bins.length - 1 && seen + bins[b] <= rank) seen += bins[b++]
    return b
  }
  const width = (to - from) / bins.length
  axis.from = from + binOfRank(ranks[0]) * width
  axis.to = from + (binOfRank(ranks[1]) + 1) * width
  return axis.to - axis.from >= (to - from) * QUANTILE_FINE
}

// → [minX, maxX, minY, maxY], each axis's [q, 1−q] quantiles widened to their bins, or
// null when an axis has no extent.
function quantileBox(chunks, count, q) {
  const { ranges, n } = xyRange(chunks, count)
  if (!ranges.every((a) => a.to > a.from)) return null
  const ranks = [Math.floor(q * (n - 1)), Math.ceil((1 - q) * (n - 1))]
  const axes = ranges.map((a) => ({ ...a, bins: new Uint32Array(QUANTILE_BINS), below: 0 }))
  countAxes(chunks, count, axes)
  const fine = axes.map((a) => narrowToRanks(a, ranks))
  if (!fine.every(Boolean)) {
    // A second count; an axis that was fine already keeps its range.
    const again = axes.map((a) => ({ ...a, bins: a.bins.fill(0) }))
    countAxes(chunks, count, again)
    again.forEach((a, k) => {
      if (fine[k]) return
      narrowToRanks(a, ranks)
      axes[k] = a
    })
  }
  return axes.flatMap((a) => [a.from, a.to])
}

// The DENSE CORE of a cloud's footprint: the box a product covers by default.
// The raw min/max is not it — an oblique capture sees far past its site (St
// Nazaire's −26° frames reach nearly to the horizon), and a handful of far points
// stretch the grid, coarsen the auto GSD and leave most cells empty. Far
// background thins out per area, so a density test separates it:
//   1. per-axis [q, 1−q] quantiles drop extreme flyers;
//   2. a bins×bins histogram over that box counts points per cell (twice: the
//      second pass over the first result, for site-scale edge resolution);
//   3. the core is the bounding box (+1 cell) of the cells holding at least
//      `densityFraction` of the density a typical POINT sits in (the point-
//      weighted median cell count) — a sparse but real site edge stays, a thin far
//      field goes. Not a cell percentile: when thin background occupies most
//      cells, any cell percentile is itself background and the test cuts nothing;
//      and not the max, which one dense blob would inflate until it cut the site.
// Every step counts all the points and none depends on where a point comes in the
// list, so a cloud gives the same box in any order (in memory, or read from its
// octree).
// pos: interleaved xyz in FRAME coordinates (only x, y are read); count points.
// → { minX, minY, maxX, maxY, inside } or null for degenerate input.
export function coreExtent(pos, count, { bins = 128, quantile = 0.001, densityFraction = 0.02 } = {}) {
  if (!(count >= 2)) return null
  // `pos`: one buffer or chunks (core/bufferLimit.js posChunks); `eachXY` visits the
  // first `count` points.
  const { chunks } = posChunks(pos)
  const eachXY = (fn) => {
    let left = count
    for (const c of chunks) {
      const n = Math.min(left, c.length / 3)
      for (let j = 0; j < n; j++) fn(c[3 * j], c[3 * j + 1])
      left -= n
      if (!left) break
    }
  }
  const quantiles = quantileBox(chunks, count, quantile)
  if (!quantiles) return null

  // One density pass over a box → the dense sub-box (+1 cell margin). Run twice:
  // the first box spans any far field, so its cells are coarse; the second, over
  // the first result, puts the edges to ~1% of the site.
  function densePass(bx0, bx1, by0, by1) {
    const cw = (bx1 - bx0) / bins,
      ch = (by1 - by0) / bins
    const hist = new Uint32Array(bins * bins)
    eachXY((x, y) => {
      const c = Math.floor((x - bx0) / cw),
        r = Math.floor((y - by0) / ch)
      if (c < 0 || r < 0 || c > bins || r > bins) return
      hist[Math.min(r, bins - 1) * bins + Math.min(c, bins - 1)]++
    })
    const occupied = []
    let total = 0
    for (const v of hist)
      if (v) {
        occupied.push(v)
        total += v
      }
    if (!occupied.length) return null
    // Point-weighted median: walk cells from the densest down until half the
    // points are covered; that cell's count is what a typical point experiences.
    occupied.sort((a, b) => b - a)
    let acc = 0,
      typical = occupied[0]
    for (const v of occupied) {
      acc += v
      typical = v
      if (acc >= total / 2) break
    }
    const threshold = Math.max(1, densityFraction * typical)
    let c0 = bins,
      c1 = -1,
      r0 = bins,
      r1 = -1
    for (let r = 0; r < bins; r++)
      for (let c = 0; c < bins; c++) {
        if (hist[r * bins + c] < threshold) continue
        if (c < c0) c0 = c
        if (c > c1) c1 = c
        if (r < r0) r0 = r
        if (r > r1) r1 = r
      }
    if (c1 < 0) return null
    return [
      bx0 + Math.max(0, c0 - 1) * cw,
      bx0 + Math.min(bins, c1 + 2) * cw,
      by0 + Math.max(0, r0 - 1) * ch,
      by0 + Math.min(bins, r1 + 2) * ch,
    ]
  }
  const first = densePass(...quantiles)
  if (!first) return null
  const box = densePass(...first) ?? first
  const [minX, maxX, minY, maxY] = box
  let inside = 0
  eachXY((x, y) => {
    if (x >= minX && x <= maxX && y >= minY && y <= maxY) inside++
  })
  return { minX, minY, maxX, maxY, inside }
}

// The grid a DEM of `allPoints` ({x,y,z} in the frame, iterable, or packed as { pos,
// count }, read in one pass over the buffers) gets: `opts.bounds` ({ minX,
// minY, maxX, maxY }, e.g. coreExtent) limits it, and points outside are LEFT OUT —
// clamping them into the edge cells would pile far background onto the border. The
// auto GSD (suggestGsd) then reflects the points inside, unless `opts.autoGsd` gives
// it; with `opts.cover` the grid spans the whole of `bounds` (a surveyed area), not only
// the points inside. `opts.maxGrid` (default 4,096,
// Infinity for none) caps the longer side by growing the GSD.
// → { points (the ones inside, iterable, with length), width, height, gsd, originX,
//     originY, requestedGsd } | null
export function demGeometry(allPoints, opts = {}) {
  const { maxGrid = 4096 } = opts
  const b = opts.bounds
  const isIn = b ? (x, y) => x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY : null
  let points = allPoints
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity
  if (allPoints?.pos) {
    // Packed xyz ({ pos, count }, pos one buffer or chunks): one pass over the buffers.
    const { chunks } = posChunks(allPoints.pos)
    const count = allPoints.count ?? chunks.reduce((n, c) => n + c.length / 3, 0)
    let n = 0
    for (let left = count, ci = 0; left > 0 && ci < chunks.length; ci++) {
      const c = chunks[ci],
        m = Math.min(left, c.length / 3)
      for (let j = 0; j < 3 * m; j += 3) {
        const x = c[j],
          y = c[j + 1]
        if (isIn && !isIn(x, y)) continue
        n++
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
      left -= m
    }
    points = {
      length: n,
      *[Symbol.iterator]() {
        const p = { x: 0, y: 0, z: 0 }
        for (let left = count, ci = 0; left > 0 && ci < chunks.length; ci++) {
          const c = chunks[ci],
            m = Math.min(left, c.length / 3)
          for (let j = 0; j < 3 * m; j += 3) {
            if (isIn && !isIn(c[j], c[j + 1])) continue
            p.x = c[j]
            p.y = c[j + 1]
            p.z = c[j + 2]
            yield p
          }
          left -= m
        }
      },
    }
  } else {
    if (isIn) {
      let n = 0
      for (const p of allPoints) if (isIn(p.x, p.y)) n++
      points = {
        length: n,
        *[Symbol.iterator]() {
          for (const p of allPoints) if (isIn(p.x, p.y)) yield p
        },
      }
    }
    if (points.length >= 1)
      for (const p of points) {
        if (p.x < minX) minX = p.x
        if (p.x > maxX) maxX = p.x
        if (p.y < minY) minY = p.y
        if (p.y > maxY) maxY = p.y
      }
  }
  if (points.length < 1) return null
  if (opts.cover && b) ({ minX, minY, maxX, maxY } = b)
  if (!(maxX > minX) || !(maxY > minY)) return null

  // A chosen cell size, else the one a chosen long side (px) implies, else auto: about
  // one point a cell over the points' box (suggestGsd, from the box found above).
  const spanMax = Math.max(maxX - minX, maxY - minY)
  const requestedGsd =
    requestedGsdFor(opts, spanMax) ||
    opts.autoGsd ||
    (points.length < 2 ? 0 : Math.sqrt(((maxX - minX) * (maxY - minY)) / points.length))
  if (!(requestedGsd > 0)) return null
  let gsd = requestedGsd
  // Cap the grid: grow gsd so the longer side (ceil(span/gsd)+1) stays ≤ maxGrid.
  if (spanMax / gsd > maxGrid - 1) gsd = spanMax / (maxGrid - 1)

  // Held at the cap against rounding, as surface.js gridGeometry.
  const width = Math.min(maxGrid, Math.max(1, Math.ceil((maxX - minX) / gsd) + 1))
  const height = Math.min(maxGrid, Math.max(1, Math.ceil((maxY - minY) / gsd) + 1))
  // Top-left origin: row 0 is the max-Y edge.
  return { points, width, height, gsd, originX: minX, originY: maxY, requestedGsd }
}

// Rasterise `points` ({x,y,z} in the frame) into a height grid.
//   opts:
//     gsd        — cell size in frame units; auto (suggestGsd) when omitted
//     aggregate  — 'surface' (the default, DEM_DEFAULTS) | 'median' | 'max' | 'min' | 'mean'
//     fromPhotos — false for an imported cloud: 'surface' then keeps its small raised
//                  patches and its heights as they are (repairSurface)
//     fillMethod — 'none' | 'nearest' | 'idw' (default)
//     fillRadius — cells; hole-fill search radius (0 = no fill)
//     maxGrid    — hard cap on the longer grid side; gsd is grown to respect it
//     memBudgetBytes — working-memory budget for the grid (+ median buffers);
//                  the caller subtracts anything it already holds (the points)
//     area       — the surveyed area (demArea.js surveyArea): every gap inside it is
//                  filled; with `inRegion`, `toSfm` and `keepAll` as completeSurface's
//     emptyCells — the cells that fill has to make, where the caller counted them
// Returns { width, height, gsd, originX, originY, data:Float32Array (NaN=nodata),
//           mask:Uint8Array (1=has data, incl. filled), support:Uint8Array (255 = a
//           cell points landed in, 0 = filled by interpolation or empty), zMin, zMax,
//           count, filled, holesFilled (of `filled`, the cells `fillHoles` interpolated),
//           areaFilled (of `filled`, the gaps of the surveyed area), cut (measured cells
//           in small islands outside the area and the dense core, left out),
//           aggregate (the one used: a median past the budget becomes the mean) }.
//     fillHoles  — after the radius fill, also interpolate every enclosed nodata
//                  area (fillEnclosedGaps): the ground under removed buildings
export function rasterizeDem(allPoints, opts = {}) {
  const { fillMethod = 'idw', fillHoles = false, area = null } = opts
  // The area's fill makes every gap in it, the small ones first (completeSurface): the
  // radius fill comes after it, for the cells it left (fillArea).
  const fillRadius = area ? 0 : (opts.fillRadius ?? 2)
  const geom = demGeometry(allPoints, opts)
  if (!geom) return null
  const { points, width, height, gsd, originX, originY } = geom
  const cells = width * height
  const budget = Number.isFinite(opts.memBudgetBytes) ? opts.memBudgetBytes : DEFAULT_BUDGET_BYTES
  const fill = area ? demAreaBytes(cells, opts.emptyCells) : fillHoles ? cells * ENCLOSED_FILL_BYTES_PER_CELL : 0
  const { aggregate, needBytes: need } = planDemGrid({
    cells,
    points: points.length,
    budget,
    aggregate: opts.aggregate,
    fill,
  })
  if (!Number.isSafeInteger(cells) || need > budget) throw userError(memoryRefusal('dem', need, budget, 'dem'))
  const {
    data,
    measured,
    count,
    filled: radiusFilled,
  } = rasterizeWindow(
    points,
    { width, height, gsd, originX, originY },
    { aggregate, fillMethod, fillRadius, fromPhotos: opts.fromPhotos },
  )
  // Direct support, the DEM's record of where it was measured rather than filled.
  const support = measured
  for (let i = 0; i < cells; i++) if (support[i]) support[i] = 255
  let filled = radiusFilled
  let areaFilled = 0,
    holesFilled = 0,
    cut = 0
  if (area) {
    const done = fillArea(data, support, { width, height, gsd, originX, originY }, area, {
      fillMethod,
      fillRadius: opts.fillRadius,
      inRegion: opts.inRegion,
      toSfm: opts.toSfm,
      keep: opts.keepAll,
    })
    areaFilled = done.filled
    cut = done.cut
  } else if (fillHoles) holesFilled = fillEnclosedGaps(data, width, height)
  filled += areaFilled + holesFilled

  const mask = new Uint8Array(cells)
  let zMin = Infinity,
    zMax = -Infinity,
    measuredCells = 0,
    valid = 0
  for (let i = 0; i < cells; i++) {
    if (!Number.isNaN(data[i])) {
      mask[i] = 1
      valid++
      if (support[i]) measuredCells++
      if (data[i] < zMin) zMin = data[i]
      if (data[i] > zMax) zMax = data[i]
    }
  }
  // Islands may have been emptied: the counts are those of the grid returned.
  if (area) filled = valid - measuredCells
  if (zMin > zMax) {
    zMin = 0
    zMax = 0
  }

  return {
    width,
    height,
    gsd,
    originX,
    originY,
    data,
    mask,
    support,
    zMin,
    zMax,
    count: area ? measuredCells : count,
    filled,
    holesFilled,
    areaFilled,
    cut,
    aggregate,
  }
}

// The support plane of a tiled DEM's overview: each overview cell gets the share of
// its full-resolution DEM cells that points landed in, 0–255 (255 = all measured).
// `scale` full cells per overview cell a side (2^k for COG level k, whose size halves
// with floor, so the last odd row and column fall outside, as in the COG's own level).
// add() takes rasterizeDemBlocks' blocks ({ col0, row0, width, height, data, measured }).
export function createSupportOverview(ovWidth, ovHeight, scale) {
  const measured = new Uint32Array(ovWidth * ovHeight)
  const valid = new Uint32Array(ovWidth * ovHeight)
  return {
    add({ col0, row0, width, height, data, measured: m }) {
      for (let r = 0; r < height; r++) {
        const oy = Math.floor((row0 + r) / scale)
        if (oy >= ovHeight) break
        for (let c = 0; c < width; c++) {
          const ox = Math.floor((col0 + c) / scale)
          if (ox >= ovWidth) break
          const i = r * width + c
          if (Number.isNaN(data[i])) continue
          const o = oy * ovWidth + ox
          valid[o]++
          if (m[i]) measured[o]++
        }
      }
    },
    finish() {
      const out = new Uint8Array(ovWidth * ovHeight)
      for (let i = 0; i < out.length; i++) if (valid[i]) out[i] = Math.round((255 * measured[i]) / valid[i])
      return out
    },
  }
}

// Whether `a` sorts before `b` in a Float64Array's sort: ascending, −0 before +0, NaN last.
function sortsBefore(a, b) {
  if (a < b) return true
  if (a > b || a !== a) return false
  if (b !== b) return true
  return a === 0 && b === 0 && 1 / a < 0 && 1 / b > 0
}

// Aggregate `points` into the cells of one grid window ({ width, height, gsd, originX,
// originY }, top-left origin), repair the top surface, and fill its holes within
// `fillRadius`. Points outside the window are skipped. A block of a tiled DEM is a window
// over its core plus a halo of demHalo cells: aggregation is per cell, the repairs and
// the fill read no farther, so the core comes out exactly as from the whole grid.
// → { data: Float32Array (NaN = nodata), measured (1 where the cell holds a height of its
//     own points), count (those), filled }
export function rasterizeWindow(
  points,
  geom,
  { aggregate = AGGREGATE, fillMethod = 'idw', fillRadius = 2, fromPhotos } = {},
) {
  const { width, height, gsd, originX, originY } = geom
  const cells = width * height
  const surface = aggregate === 'surface' ? surfaceCells(cells) : null
  const data = surface?.data ?? new Float32Array(cells).fill(NaN)
  const cellOf = (p) => {
    const col = Math.floor((p.x - originX) / gsd),
      row = Math.floor((originY - p.y) / gsd)
    // A point on the window's far edge (x = originX + width·gsd) belongs to its last cell.
    const c = col === width && p.x - originX <= width * gsd ? width - 1 : col
    const r = row === height && originY - p.y <= height * gsd ? height - 1 : row
    return c >= 0 && c < width && r >= 0 && r < height ? r * width + c : -1
  }

  if (sorts(aggregate)) {
    // Counting sort by cell into one typed buffer — no per-cell JS arrays or Map,
    // so it costs ArrayBuffer memory (accounted by the caller), not V8 heap. off[i]
    // ends as cell i's first slot: prefix sums give each cell's end, and the scatter
    // fills every cell from its end downwards.
    const off = new Uint32Array(cells + 1)
    let n = 0
    for (const p of points) {
      const i = cellOf(p)
      if (i >= 0) {
        off[i]++
        n++
      }
    }
    for (let i = 1; i < cells; i++) off[i] += off[i - 1]
    off[cells] = n
    const zs = new Float64Array(n)
    for (const p of points) {
      const i = cellOf(p)
      if (i >= 0) zs[--off[i]] = p.z
    }
    // Most cells hold a few points: those are sorted in place (insertion sort, in the
    // order Float64Array sort gives), the rest by sort, which costs a view per cell.
    for (let i = 0; i < cells; i++) {
      const a = off[i],
        b = off[i + 1]
      if (b === a) continue
      if (b - a <= 16) {
        for (let k = a + 1; k < b; k++) {
          const v = zs[k]
          let m = k
          for (; m > a && sortsBefore(v, zs[m - 1]); m--) zs[m] = zs[m - 1]
          zs[m] = v
        }
      } else zs.subarray(a, b).sort()
      if (surface) takeSurface(surface, i, zs, a, b, gsd)
      else data[i] = zs[a + ((b - a) >> 1)]
    }
  } else if (aggregate === 'mean') {
    const sum = new Float64Array(cells)
    const cnt = new Uint32Array(cells)
    for (const p of points) {
      const idx = cellOf(p)
      if (idx >= 0) {
        sum[idx] += p.z
        cnt[idx]++
      }
    }
    for (let i = 0; i < cells; i++) if (cnt[i]) data[i] = sum[i] / cnt[i]
  } else {
    const takeMax = aggregate !== 'min'
    for (const p of points) {
      const idx = cellOf(p)
      if (idx < 0) continue
      const cur = data[idx]
      if (Number.isNaN(cur)) data[idx] = p.z
      else if (takeMax ? p.z > cur : p.z < cur) data[idx] = p.z
    }
  }

  // Which cells hold a height of their own points, before anything is filled.
  const measured = new Uint8Array(cells)
  for (let i = 0; i < cells; i++) measured[i] = Number.isNaN(data[i]) ? 0 : 1
  if (surface) repairSurface(surface, measured, width, height, gsd, { fromPhotos })
  // The fill reads every cell with a height, the repaired ones too.
  const held = new Uint8Array(cells)
  let count = 0,
    repaired = 0
  for (let i = 0; i < cells; i++) {
    held[i] = Number.isNaN(data[i]) ? 0 : 1
    count += measured[i]
    repaired += held[i] & ~measured[i] & 1
  }
  const near =
    fillMethod !== 'none' && fillRadius > 0 ? fillNodata(data, held, width, height, fillRadius, fillMethod) : 0
  return { data, measured, count, filled: repaired + near }
}

// A DEM too big for one plane (SAT-3) is built block by block: the points are binned by
// the block their cell is in (binDemBlocks), and each block's window, its core plus a
// halo of demHalo cells, is rasterised by rasterizeWindow (rasterizeDemBlock), so its
// core comes out exactly as from the whole grid. The blocks are independent: one worker
// runs them in turn (rasterizeDemBlocks), or several share them (workers/ops/dem.js).

// The block plan of a tiled DEM. `pos` (Float64 xyz in the frame, one buffer or chunks,
// core/bufferLimit.js posChunks), `count` points; those outside `opts.bounds` or the grid
// are left out, as demGeometry does. `geom` is demGeometry's grid (any size).
// A window reaches `halo` cells into each neighbour, so of a neighbour's points it needs
// only those near the shared edge: each block also lists its edge points (within halo + 1
// cells of any of its sides: one more than the halo, for a point that rounds onto the
// window's far edge). Both lists keep the points' order, so the points a window gets, and
// their order, are those it would get from the whole neighbours.
// `opts.shared`: the plan's lists in shared memory (core/bigArray.js), for workers that
// build blocks from the same points.
// → { nbx, nby, blockSize, halo, start, edgeStart, edge, order, inside } — block k's
//     points are order[start[k]] … order[start[k + 1] − 1], its edge points
//     order[edge[edgeStart[k]]] …
export function binDemBlocks(pos, count, geom, opts = {}) {
  const { blockSize = 2048, bounds = null, shared = false } = opts
  const { width: W, height: H, gsd, originX, originY } = geom
  const B = blockSize,
    halo = demHalo(opts)
  if (halo > B) throw new Error(`rasterizeDemBlocks: a halo of ${halo} cells exceeds the block size ${B}`)
  const nbx = Math.ceil(W / B),
    nby = Math.ceil(H / B),
    nBlocks = nbx * nby
  const { chunks } = posChunks(pos)
  const EDGE = 1 << 30 // flags an edge point in blockOf (a block index stays far below it)
  const margin = halo > 0 ? halo + 1 : 0
  const start = new Uint32Array(nBlocks + 1),
    edgeStart = new Uint32Array(nBlocks + 1)
  // Each point's block (−1 left out, EDGE flagged).
  const blockOf = new Int32Array(count)
  for (let i = 0, ci = 0; ci < chunks.length && i < count; ci++) {
    const c = chunks[ci]
    for (let j = 0; j < c.length && i < count; j += 3, i++) {
      const x = c[j],
        y = c[j + 1]
      const col = Math.floor((x - originX) / gsd),
        row = Math.floor((originY - y) / gsd)
      if (
        !(col >= 0 && row >= 0 && col < W && row < H) ||
        (bounds && !(x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY))
      ) {
        blockOf[i] = -1
        continue
      }
      const bcol = Math.floor(col / B),
        brow = Math.floor(row / B)
      const bi = brow * nbx + bcol
      start[bi + 1]++
      const lc = col - bcol * B,
        lr = row - brow * B
      if (margin && (lc < margin || lc >= B - margin || lr < margin || lr >= B - margin)) {
        blockOf[i] = bi | EDGE
        edgeStart[bi + 1]++
      } else blockOf[i] = bi
    }
  }
  for (let k = 0; k < nBlocks; k++) {
    start[k + 1] += start[k]
    edgeStart[k + 1] += edgeStart[k]
  }
  const inside = start[nBlocks]
  // order[j]: the point in slot j, block by block; edge: the slots of the edge points.
  const list = (n) => (shared ? sharedArray(Uint32Array, n, { minBytes: 0 }) : new Uint32Array(n))
  const order = list(inside),
    edge = list(edgeStart[nBlocks])
  {
    const next = start.slice(0, nBlocks),
      nextEdge = edgeStart.slice(0, nBlocks)
    for (let i = 0; i < count; i++) {
      const v = blockOf[i]
      if (v < 0) continue
      const bi = v & ~EDGE
      const j = next[bi]++
      order[j] = i
      if (v & EDGE) edge[nextEdge[bi]++] = j
    }
  }
  return { nbx, nby, blockSize: B, halo, start, edgeStart, edge, order, inside }
}

// Block k of a binned tiled DEM (binDemBlocks' `plan` over the same `pos` and `geom`,
// with the same aggregate and fill): its window rasterised, its core cut out.
// → { col0, row0, width, height, data (Float32 heights, NaN = nodata), measured (1 where
//     points landed), count (measured cells), filled, zMin, zMax (Infinity / −Infinity
//     when empty) }
export function rasterizeDemBlock(pos, plan, geom, k, opts = {}) {
  const { aggregate = AGGREGATE, fillMethod = 'idw', fillRadius = 2, fromPhotos } = opts
  const { width: W, height: H, gsd, originX, originY } = geom
  const { nbx, nby, blockSize: B, halo, start, edgeStart, edge, order } = plan
  const { chunks, shift, mask } = posChunks(pos)
  const bx = k % nbx,
    by = Math.floor(k / nbx)
  const col0 = bx * B,
    row0 = by * B,
    bw = Math.min(B, W - col0),
    bh = Math.min(B, H - row0)
  const ex0 = Math.max(0, col0 - halo),
    ey0 = Math.max(0, row0 - halo)
  const ew = Math.min(W, col0 + bw + halo) - ex0,
    eh = Math.min(H, row0 + bh + halo) - ey0
  // The window's points: all of this block's and its neighbours' edge points (the halo
  // is ≤ one block), block by block in row-major order. Slot runs [list, from, to): a slot
  // is list[s] for an edge run, s itself for the block's own run; slot j is point order[j].
  const runs = []
  for (let ny = Math.max(0, by - 1); ny <= Math.min(nby - 1, by + 1); ny++)
    for (let nx = Math.max(0, bx - 1); nx <= Math.min(nbx - 1, bx + 1); nx++) {
      const n = ny * nbx + nx
      if (n === k) {
        if (start[n + 1] > start[n]) runs.push([null, start[n], start[n + 1]])
      } else if (edgeStart[n + 1] > edgeStart[n]) runs.push([edge, edgeStart[n], edgeStart[n + 1]])
    }
  // One reused object: rasterizeWindow reads each point before taking the next.
  const pt = { x: 0, y: 0, z: 0 }
  const points = {
    *[Symbol.iterator]() {
      for (const [list, from, to] of runs)
        for (let s = from; s < to; s++) {
          const j = list ? list[s] : s
          const i = order[j]
          const c = chunks[i >>> shift],
            o = (i & mask) * 3
          pt.x = c[o]
          pt.y = c[o + 1]
          pt.z = c[o + 2]
          yield pt
        }
    },
  }
  const win = rasterizeWindow(
    points,
    { width: ew, height: eh, gsd, originX: originX + ex0 * gsd, originY: originY - ey0 * gsd },
    { aggregate, fillMethod, fillRadius, fromPhotos },
  )
  const data = new Float32Array(bw * bh)
  const measured = new Uint8Array(bw * bh)
  const cx = col0 - ex0,
    cy = row0 - ey0
  let count = 0,
    filled = 0,
    zMin = Infinity,
    zMax = -Infinity
  for (let r = 0; r < bh; r++) {
    const src = (cy + r) * ew + cx
    data.set(win.data.subarray(src, src + bw), r * bw)
    measured.set(win.measured.subarray(src, src + bw), r * bw)
    for (let c = 0; c < bw; c++) {
      const z = data[r * bw + c]
      if (Number.isNaN(z)) continue
      if (win.measured[src + c]) count++
      else filled++
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
  }
  return { col0, row0, width: bw, height: bh, data, measured, count, filled, zMin, zMax }
}

// A tiled DEM on one worker: binDemBlocks, then each block's core handed to
// `onBlock({ col0, row0, width, height, data, measured })` (awaited) in row-major block
// order. `opts` as binDemBlocks' and rasterizeDemBlock's. Enclosed gaps (fillHoles) need the whole grid and are not filled here.
// → { width, height, gsd, originX, originY, count, filled, zMin, zMax, blocks }
export async function rasterizeDemBlocks(pos, count, geom, opts = {}, { onBlock, onProgress = () => {} } = {}) {
  const { width: W, height: H, gsd, originX, originY } = geom
  const plan = binDemBlocks(pos, count, geom, opts)
  const nBlocks = plan.nbx * plan.nby
  let measuredCells = 0,
    filled = 0,
    zMin = Infinity,
    zMax = -Infinity
  for (let k = 0; k < nBlocks; k++) {
    const b = rasterizeDemBlock(pos, plan, geom, k, opts)
    measuredCells += b.count
    filled += b.filled
    if (b.zMin < zMin) zMin = b.zMin
    if (b.zMax > zMax) zMax = b.zMax
    await onBlock?.({
      col0: b.col0,
      row0: b.row0,
      width: b.width,
      height: b.height,
      data: b.data,
      measured: b.measured,
    })
    onProgress(k + 1, nBlocks)
  }
  if (zMin > zMax) {
    zMin = 0
    zMax = 0
  }
  return { width: W, height: H, gsd, originX, originY, count: measuredCells, filled, zMin, zMax, blocks: nBlocks }
}

// Fill nodata cells by inverse-distance weighting over measured cells within
// `radius` (in cells). Writes into `data` but reads only `measured`, so filled
// cells never seed further fills. Returns the number of cells filled.
export function fillNodata(data, measured, width, height, radius, method = 'idw') {
  let filled = 0
  const r = Math.max(0, Math.floor(radius))
  const r2 = r * r
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const idx = row * width + col
      if (measured[idx]) continue
      let wsum = 0,
        vsum = 0
      let nearest = -1,
        nearestD2 = Infinity
      for (let dr = -r; dr <= r; dr++) {
        const rr = row + dr
        if (rr < 0 || rr >= height) continue
        for (let dc = -r; dc <= r; dc++) {
          const cc = col + dc
          if (cc < 0 || cc >= width) continue
          const d2 = dr * dr + dc * dc
          if (d2 === 0 || d2 > r2) continue
          const nIdx = rr * width + cc
          if (!measured[nIdx]) continue
          if (d2 < nearestD2) {
            nearestD2 = d2
            nearest = nIdx
          }
          const w = 1 / d2
          wsum += w
          vsum += w * data[nIdx]
        }
      }
      if (nearest >= 0) {
        data[idx] = method === 'nearest' ? data[nearest] : vsum / wsum
        filled++
      }
    }
  }
  return filled
}

/**
 * The surveyed area given to a DEM plane (demArea.js completeSurface), then the radius
 * fill for the cells still empty, those just outside the area, from any cell with a height;
 * a Region bounds that fill as it bounds the area's.
 * → completeSurface's { filled, cut } (the area's alone), and `nearby` (the radius fill's).
 */
export function fillArea(data, measured, grid, area, { fillMethod = 'idw', fillRadius = 2, ...options } = {}) {
  const done = completeSurface(data, measured, grid, area, { ...options, speckle: fillRadius })
  if (fillMethod === 'none' || !(fillRadius > 0)) return { ...done, nearby: 0 }
  const { width, height, gsd, originX, originY } = grid
  const held = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i++) held[i] = Number.isNaN(data[i]) ? 0 : 1
  let nearby = fillNodata(data, held, width, height, fillRadius, fillMethod)
  const { inRegion, toSfm } = options
  if (nearby && inRegion && toSfm)
    for (let i = 0; i < data.length; i++) {
      if (held[i] || Number.isNaN(data[i])) continue
      const x = originX + ((i % width) + 0.5) * gsd,
        y = originY - (((i / width) | 0) + 0.5) * gsd
      if (inRegion(toSfm([x, y, data[i]]))) continue
      data[i] = NaN
      nearby--
    }
  return { ...done, nearby }
}

// Working memory of fillEnclosedGaps per grid cell: the exterior mask and queue
// (5 B) plus a pull–push pyramid of Float64 values and Float32 weights (12 B per
// cell, 4/3 of that over all levels).
export const ENCLOSED_FILL_BYTES_PER_CELL = 21

// Fill every ENCLOSED nodata area — one that does not reach the grid border —
// with a smooth surface from the measured cells around it. This is what a DTM
// needs once buildings and trees are removed: the ground under a roof was never
// seen, and a radius-limited fill (fillNodata) leaves a building-sized hole.
// Nodata reaching the border is the edge of the survey and stays nodata, so the
// grid never grows past what was measured.
//
// Method: pull–push (Gortler et al. 1996). Pull averages the grid into a pyramid
// of halved levels, each cell the weighted mean of its 2×2 children with weight
// min(1, Σ child weights), until one cell remains. Push walks back down: a cell's
// value blends its own mean with the bilinearly sampled level above it by its
// weight, so an empty cell takes the coarse surface and a partly empty one a mix.
// Only the enclosed cells of the finest level are written. O(cells), no
// iteration count to choose, and a hole of any size is spanned.
// Writes into `data` (NaN = nodata); returns the number of cells filled.
export function fillEnclosedGaps(data, width, height) {
  const n = width * height
  // The exterior: nodata cells connected to the border through nodata.
  const outside = new Uint8Array(n)
  const queue = new Int32Array(n)
  let head = 0,
    tail = 0
  const seed = (k) => {
    if (!outside[k] && Number.isNaN(data[k])) {
      outside[k] = 1
      queue[tail++] = k
    }
  }
  for (let c = 0; c < width; c++) {
    seed(c)
    seed((height - 1) * width + c)
  }
  for (let r = 0; r < height; r++) {
    seed(r * width)
    seed(r * width + width - 1)
  }
  while (head < tail) {
    const k = queue[head++]
    const r = (k / width) | 0,
      c = k - r * width
    if (c > 0) seed(k - 1)
    if (c < width - 1) seed(k + 1)
    if (r > 0) seed(k - width)
    if (r < height - 1) seed(k + width)
  }
  let enclosed = 0,
    measured = 0
  for (let k = 0; k < n; k++) {
    if (!Number.isNaN(data[k])) measured++
    else if (!outside[k]) enclosed++
  }
  if (!enclosed || !measured) return 0

  // Pull.
  const levels = []
  {
    const val = new Float64Array(n),
      wt = new Float32Array(n)
    for (let k = 0; k < n; k++)
      if (!Number.isNaN(data[k])) {
        val[k] = data[k]
        wt[k] = 1
      }
    levels.push({ w: width, h: height, val, wt })
  }
  while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
    const { w, h, val, wt } = levels[levels.length - 1]
    const w2 = Math.ceil(w / 2),
      h2 = Math.ceil(h / 2)
    const v2 = new Float64Array(w2 * h2),
      t2 = new Float32Array(w2 * h2)
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const t = wt[r * w + c]
        if (!t) continue
        const p = (r >> 1) * w2 + (c >> 1)
        v2[p] += t * val[r * w + c]
        t2[p] += t
      }
    }
    for (let p = 0; p < v2.length; p++) {
      if (t2[p] > 0) {
        v2[p] /= t2[p]
        t2[p] = Math.min(1, t2[p])
      }
    }
    levels.push({ w: w2, h: h2, val: v2, wt: t2 })
  }

  // Push: every coarser level is complete before the finer one samples it.
  for (let l = levels.length - 2; l >= 0; l--) {
    const { w, h, val, wt } = levels[l]
    const up = levels[l + 1]
    const finest = l === 0
    for (let r = 0; r < h; r++) {
      // This cell's centre in the coarser level's cell coordinates.
      const fy = Math.min(up.h - 1, Math.max(0, (r + 0.5) / 2 - 0.5))
      const r0 = Math.floor(fy),
        r1 = Math.min(up.h - 1, r0 + 1),
        ty = fy - r0
      for (let c = 0; c < w; c++) {
        const k = r * w + c
        const t = wt[k]
        if (t >= 1) continue
        if (finest && outside[k]) continue
        const fx = Math.min(up.w - 1, Math.max(0, (c + 0.5) / 2 - 0.5))
        const c0 = Math.floor(fx),
          c1 = Math.min(up.w - 1, c0 + 1),
          tx = fx - c0
        const a = up.val[r0 * up.w + c0] * (1 - tx) + up.val[r0 * up.w + c1] * tx
        const b = up.val[r1 * up.w + c0] * (1 - tx) + up.val[r1 * up.w + c1] * tx
        const coarse = a * (1 - ty) + b * ty
        val[k] = t * val[k] + (1 - t) * coarse
        if (!finest) wt[k] = 1
      }
    }
  }
  const fine = levels[0].val
  for (let k = 0; k < n; k++) if (Number.isNaN(data[k]) && !outside[k]) data[k] = fine[k]
  return enclosed
}
