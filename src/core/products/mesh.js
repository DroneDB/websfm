// Mesh generation (screened Poisson) — pure, no Vue/Pinia/OPFS/DOM. A products-stage
// concern like dem.js / ortho.js. Takes the flat dense cloud (pos/col/nrm), runs the
// wasm Poisson solver (injected — the worker wires the real one; tests pass a stub),
// parses its flat byte buffer, and transfers colour from the dense cloud onto the new
// Poisson vertices. Everything stays flat typed arrays (no per-vertex objects).

import { MESH_DEFAULTS } from '../defaults.user.js'
import { MESH_TUNING } from '../tuning.js'
import { createCellIndex } from './cellIndex.js'
import { decimateMesh } from './meshDecimate.js'
import { pluralize } from '../textFormat.js'
import { maxOf } from '../stats.js'
import { localArray } from '../bigArray.js'
import { isOpen, poissonHeapBytes } from './meshHeap.js'
import { finishBytes, HEAP32_BYTES, octreeLoad, solverFor } from './meshMemory.js'
import {
  TRIM_DENSITY_BACKOFF,
  bandCount,
  bandSamples,
  dropSmallPieces,
  joinSeams,
  someTriangles,
  planMeshTiles,
  poissonGrid,
  seamArgs,
  stitchTiles,
  supportMedian,
  tileInput,
} from './meshTiles.js'

// Parse the wasm byte buffer into typed arrays. Layout (little-endian):
//   header [u32 nVerts, u32 nTris] + f32 positions (3·nVerts) + u32 indices (3·nTris).
// Returns { nVerts, nTris, pos:Float32Array(3·nVerts), idx:Uint32Array(3·nTris) }.
// Byte offsets are 4-aligned throughout, so typed-array views over the buffer are safe.
export function parseMeshBuffer(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  if (u8.byteLength < 8) return { nVerts: 0, nTris: 0, pos: new Float32Array(0), idx: new Uint32Array(0) }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
  const nVerts = dv.getUint32(0, true)
  const nTris = dv.getUint32(4, true)
  const posStart = u8.byteOffset + 8
  const idxStart = posStart + nVerts * 3 * 4
  // Copy out (slice) so the returned arrays own their memory independent of `bytes`.
  const pos = new Float32Array(u8.buffer.slice(posStart, posStart + nVerts * 3 * 4))
  const idx = new Uint32Array(u8.buffer.slice(idxStart, idxStart + nTris * 3 * 4))
  return { nVerts, nTris, pos, idx }
}

// Bounding box of a flat position buffer, of the points `keep` marks when it is given.
function boxOf(pos, keep = null) {
  let x0 = Infinity,
    y0 = Infinity,
    z0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity,
    z1 = -Infinity
  const n = keep ? keep.length : pos.length / 3
  for (let i = 0; i < n; i++) {
    if (keep && !keep[i]) continue
    const x = pos[i * 3],
      y = pos[i * 3 + 1],
      z = pos[i * 3 + 2]
    if (x < x0) x0 = x
    if (x > x1) x1 = x
    if (y < y0) y0 = y
    if (y > y1) y1 = y
    if (z < z0) z0 = z
    if (z > z1) z1 = z
  }
  return { min: [x0, y0, z0], max: [x1, y1, z1] }
}
// Its longest side (world units); 0 for an empty cloud. Sizes the octree leaf cell and the
// input downsample.
const extentOf = ({ min, max }) => Math.max(0, max[0] - min[0], max[1] - min[1], max[2] - min[2])

// Cell-grid geometry at `cell` of a cloud with the bounding `box` (boxOf), for numeric key
// packing — `{ bx, by, bz, nx, ny, nz, packed }`: the base cell index per axis and the
// per-axis cell counts the `(dix·ny+diy)·nz+diz` packing multiplies by. One cell of padding
// each side means a coordinate just past the measured bound still packs to a unique in-range
// key. `packed` is false when the cell count product would exceed float64's exact
// integer range (an enormous extent against a tiny cell) — the callers then fall back
// to string keys, since a silently-colliding key is worse than a slow one.
function packingOf({ min, max }, cell) {
  // An endless cell is cell 0, also for an endless side of the box (∞ · 0 is no number).
  const cellAt = (v) => Math.floor(v * (1 / cell)) || 0
  const [ix0, iy0, iz0] = min.map(cellAt)
  const [ix1, iy1, iz1] = max.map(cellAt)
  const nx = ix1 - ix0 + 3,
    ny = iy1 - iy0 + 3,
    nz = iz1 - iz0 + 3
  return {
    bx: ix0 - 1,
    by: iy0 - 1,
    bz: iz0 - 1,
    nx,
    ny,
    nz,
    // Not for a side without a length: the box of no point, or of one infinite coordinate.
    packed: nx * ny * nz <= Number.MAX_SAFE_INTEGER && max.every((v, k) => v - min[k] >= 0),
  }
}

// createCellIndex's get/set over a Map, for string keys (an extent too large to pack).
function mapIndex() {
  const m = new Map()
  return {
    get: (k, missing) => m.get(k) ?? missing,
    set: (k, v) => {
      m.set(k, v)
    },
  }
}

// Cell key for `pack`: the packed number, or the legacy string when packing would not
// stay float64-exact. `dix/diy/diz` are offsets already rebased by `bx/by/bz`.
function cellKey(pack, dix, diy, diz) {
  return pack.packed ? (dix * pack.ny + diy) * pack.nz + diz : `${dix},${diy},${diz}`
}

// Build a voxel hash of a flat dense cloud at `cell`: numeric packed key → index of a
// representative point in that cell (last writer wins; colour is averaged upstream by
// fusion, so any occupant is fine). Same floor(coord/cell) anchoring as the fusion
// accumulator, and the same numeric `(dix·ny+diy)·nz+diz` key packing — a dense cloud
// is millions of points, and a template-string key allocates a string per point.
function buildColorGrid(pos, cell, pack) {
  const inv = 1 / cell
  const { bx, by, bz } = pack
  const grid = new Map()
  const n = pos.length / 3
  for (let i = 0; i < n; i++) {
    const dix = Math.floor(pos[i * 3] * inv) - bx
    const diy = Math.floor(pos[i * 3 + 1] * inv) - by
    const diz = Math.floor(pos[i * 3 + 2] * inv) - bz
    grid.set(cellKey(pack, dix, diy, diz), i)
  }
  return grid
}

// Colour each mesh vertex from the nearest occupied dense-cloud cell. For each vertex
// we scan a (2r+1)³ neighbourhood of cells and pick the nearest dense point by true
// distance; a vertex with no dense point in range gets the gray fallback (counted).
// Returns { col:Uint8Array(3·nVerts), misses, missed:Uint8Array(nVerts) } (1 = gray fallback).
export function transferVertexColors(meshPos, dense, cell, opts = {}) {
  const { searchRadius = MESH_TUNING.colorSearchRadius, grayFallback = MESH_TUNING.grayFallback } = opts
  const nVerts = meshPos.length / 3
  const col = new Uint8Array(nVerts * 3)
  const missed = new Uint8Array(nVerts)
  const dpos = dense.pos
  const dcol = dense.col
  if (!dpos || !dcol || !(cell > 0)) {
    for (let i = 0; i < nVerts; i++) {
      col[i * 3] = grayFallback[0]
      col[i * 3 + 1] = grayFallback[1]
      col[i * 3 + 2] = grayFallback[2]
    }
    return { col, misses: nVerts, missed: missed.fill(1) }
  }
  const pack = packingOf(boxOf(dpos), cell)
  const { bx, by, bz, nx, ny, nz } = pack
  const inv = 1 / cell
  // Every in-range cell of each vertex's (2r+1)³ neighbourhood, in vertex order.
  // Poisson extrapolates past the cloud, so a mesh vertex can sit outside the packed
  // range: skip rather than let the key alias onto an unrelated cell — out of range
  // genuinely means "no dense point here".
  // A vertex without a finite position has no cells: a NaN passes every range test below
  // and, never equal to itself, would go into the index as a new key each time, all on one
  // slot (a run that grows by 27 per such vertex, so the colouring never ends).
  const eachCell = (v, visit) => {
    const cx = Math.floor(meshPos[v * 3] * inv),
      cy = Math.floor(meshPos[v * 3 + 1] * inv),
      cz = Math.floor(meshPos[v * 3 + 2] * inv)
    if (!(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz))) return
    for (let dz = -searchRadius; dz <= searchRadius; dz++) {
      const diz = cz + dz - bz
      if (diz < 0 || diz >= nz) continue
      for (let dy = -searchRadius; dy <= searchRadius; dy++) {
        const diy = cy + dy - by
        if (diy < 0 || diy >= ny) continue
        for (let dx = -searchRadius; dx <= searchRadius; dx++) {
          const dix = cx + dx - bx
          if (dix < 0 || dix >= nx) continue
          visit(cellKey(pack, dix, diy, diz))
        }
      }
    }
  }
  // Cell → representative dense point, for the cells the vertices read only: indexing
  // the whole cloud overflowed a Map at 2^24 cells (a 29 M-point quarry cloud). Points
  // stream in index order and the last one in a cell wins — what Map.set did over the
  // whole cloud, so the colours are unchanged. String keys (an extent too large to
  // pack) keep the whole-cloud Map: they only arise at sizes a Map still holds.
  let grid
  if (pack.packed) {
    grid = createCellIndex(nVerts * 4)
    for (let v = 0; v < nVerts; v++)
      eachCell(v, (k) => {
        if (grid.get(k, -2) === -2) grid.set(k, -1)
      })
    const nd = dpos.length / 3
    for (let i = 0; i < nd; i++) {
      grid.update(
        cellKey(
          pack,
          Math.floor(dpos[i * 3] * inv) - bx,
          Math.floor(dpos[i * 3 + 1] * inv) - by,
          Math.floor(dpos[i * 3 + 2] * inv) - bz,
        ),
        i,
      )
    }
  } else {
    const all = buildColorGrid(dpos, cell, pack)
    grid = { get: (k, missing) => all.get(k) ?? missing }
  }
  let misses = 0
  for (let v = 0; v < nVerts; v++) {
    const vx = meshPos[v * 3],
      vy = meshPos[v * 3 + 1],
      vz = meshPos[v * 3 + 2]
    let bestI = -1,
      bestD2 = Infinity
    eachCell(v, (key) => {
      const idx = grid.get(key, -1)
      if (idx < 0) return
      const ex = dpos[idx * 3] - vx,
        ey = dpos[idx * 3 + 1] - vy,
        ez = dpos[idx * 3 + 2] - vz
      const d2 = ex * ex + ey * ey + ez * ez
      if (d2 < bestD2) {
        bestD2 = d2
        bestI = idx
      }
    })
    const o = v * 3
    if (bestI >= 0) {
      col[o] = dcol[bestI * 3]
      col[o + 1] = dcol[bestI * 3 + 1]
      col[o + 2] = dcol[bestI * 3 + 2]
    } else {
      col[o] = grayFallback[0]
      col[o + 1] = grayFallback[1]
      col[o + 2] = grayFallback[2]
      misses++
      missed[v] = 1
    }
  }
  return { col, misses, missed }
}

// World-unit voxel cell for the Poisson INPUT downsample of a cloud with the longest side
// `extent` at a given octree `depth`. A depth-D octree resolves nothing finer than one leaf
// cell (extent / 2^D), so we thin the input to ≈ `leafCellsPerPoint` leaf cells per point.
// Returns 0 (⇒ no downsample) for a degenerate cloud or non-positive depth.
export function meshInputCell(extent, depth, leafCellsPerPoint = 1) {
  if (!(extent > 0) || !(depth > 0)) return 0
  const leaf = extent / Math.pow(2, depth)
  return leaf * Math.max(1, leafCellsPerPoint)
}

// Voxel-subsample the Poisson input: collapse points sharing a `cell`-sized world cell
// into one averaged position + renormalised averaged normal (matches the fusion merge),
// and record how many raw points each sample stands for — its **support weight**, which
// the crate's trim and floater filter read (a 30-point surface voxel and a 1-point stray
// voxel must not look alike after thinning). Colour is dropped: mesh vertex colour is
// transferred from the FULL dense cloud afterwards. Positions come out relative to
// `origin` (Float32 — an imported cloud's absolute projected coordinates would lose
// decimetres in f32), accumulated in doubles. Returns { pos, nrm, wgt } (Float32Array).
// `cell <= 0` keeps every point (wgt all 1), still re-expressed relative to `origin`.
// `keep` (a byte per point) leaves out the points it does not mark; `box`: that of the rest,
// where the caller has it.
export function subsampleForMesh(pos, nrm, cell, origin = [0, 0, 0], keep = null, box = boxOf(pos, keep)) {
  const n = pos.length / 3
  const [ox, oy, oz] = origin
  if (!(cell > 0)) {
    let kept = n
    if (keep) for (let i = 0; i < n; i++) if (!keep[i]) kept--
    const rel = localArray(Float32Array, kept * 3)
    const relNrm = kept < n ? localArray(Float32Array, kept * 3) : nrm
    for (let i = 0, o = 0; i < n; i++) {
      if (keep && !keep[i]) continue
      rel[o * 3] = pos[i * 3] - ox
      rel[o * 3 + 1] = pos[i * 3 + 1] - oy
      rel[o * 3 + 2] = pos[i * 3 + 2] - oz
      if (kept < n) for (let d = 0; d < 3; d++) relNrm[o * 3 + d] = nrm[i * 3 + d]
      o++
    }
    return { pos: rel, nrm: relNrm, wgt: new Float32Array(kept).fill(1) }
  }
  const inv = 1 / cell
  // Numeric packed cell keys, as in the fusion accumulator — this runs over the whole
  // dense cloud (millions of points), where a template-string key allocates a string
  // per point.
  const pack = packingOf(box, cell)
  const { bx, by, bz } = pack
  // Cell → its sample, in the order the cells are first met. A Map stops at 2^24 cells,
  // which a large cloud passes at a fine leaf; string keys (an extent too large to pack)
  // keep one, as they only arise at sizes it holds.
  const cells = pack.packed ? createCellIndex(1 << 16) : new Map()
  const sampleOf = pack.packed ? (key) => cells.get(key, -1) : (key) => cells.get(key) ?? -1
  // Per sample: x, y, z, nx, ny, nz and its number of points.
  let sums = localArray(Float64Array, 7 << 16)
  let m = 0
  // Points come in runs of one cell.
  let last, o
  for (let i = 0; i < n; i++) {
    if (keep && !keep[i]) continue
    const x = pos[i * 3],
      y = pos[i * 3 + 1],
      z = pos[i * 3 + 2]
    const dix = Math.floor(x * inv) - bx
    const diy = Math.floor(y * inv) - by
    const diz = Math.floor(z * inv) - bz
    const key = cellKey(pack, dix, diy, diz)
    if (key !== last) {
      last = key
      let s = sampleOf(key)
      if (s < 0) {
        s = m++
        cells.set(key, s)
        if (7 * m > sums.length) {
          const grown = localArray(Float64Array, 2 * sums.length)
          grown.set(sums)
          sums = grown
        }
      }
      o = 7 * s
    }
    sums[o] += x - ox
    sums[o + 1] += y - oy
    sums[o + 2] += z - oz
    sums[o + 3] += nrm[i * 3]
    sums[o + 4] += nrm[i * 3 + 1]
    sums[o + 5] += nrm[i * 3 + 2]
    sums[o + 6]++
  }
  const outPos = new Float32Array(m * 3)
  const outNrm = new Float32Array(m * 3)
  const wgt = new Float32Array(m)
  for (let j = 0; j < m; j++) {
    const [x, y, z, nx, ny, nz, count] = sums.subarray(7 * j, 7 * j + 7)
    const k = 1 / count
    outPos[j * 3] = x * k
    outPos[j * 3 + 1] = y * k
    outPos[j * 3 + 2] = z * k
    const mag = Math.hypot(nx, ny, nz)
    if (mag > 1e-9) {
      outNrm[j * 3] = nx / mag
      outNrm[j * 3 + 1] = ny / mag
      outNrm[j * 3 + 2] = nz / mag
    } else {
      outNrm[j * 3 + 2] = 1
    }
    wgt[j] = count
  }
  return { pos: outPos, nrm: outNrm, wgt }
}

// Unmark in `keep` the points in sparsely occupied cells of size `cell`: a cell of at most
// two points with fewer than two of its 26 neighbours occupied, as cloudEdit.js
// removeIsolated judges them. A mask, not a new cloud: only the occupied cells take
// memory, where the clouds of a large project would be copied once more. Leaves `keep` as
// it is when no point would stay. `box`: as in subsampleForMesh. → the points unmarked.
const LONE_MAX_POINTS = 2
const LONE_MIN_NEIGHBOURS = 2
export function maskIsolated(pos, keep, cell, box = boxOf(pos, keep)) {
  const pack = packingOf(box, cell)
  const { bx, by, bz } = pack
  const inv = 1 / cell
  const counts = pack.packed ? createCellIndex() : mapIndex()
  const at = (i, d, base) => Math.floor(pos[i * 3 + d] * inv) - base
  // Marks in `keep` while it is judged: the first points of each cell, of which alone a lone
  // point can be one, and the lone among them.
  const FIRST = 2
  const LONE = 3
  let points = 0,
    lone = 0,
    full // the last cell seen that has too many points to be lone
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue
    points++
    const key = cellKey(pack, at(i, 0, bx), at(i, 1, by), at(i, 2, bz))
    if (key === full) continue
    const before = counts.get(key, 0)
    if (before <= LONE_MAX_POINTS) counts.set(key, before + 1)
    else full = key
    if (before < LONE_MAX_POINTS) keep[i] = FIRST
  }
  const isLone = (i) => {
    const [cx, cy, cz] = [at(i, 0, bx), at(i, 1, by), at(i, 2, bz)]
    if (counts.get(cellKey(pack, cx, cy, cz), 0) > LONE_MAX_POINTS) return false
    let occupied = -1 // its own cell
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) if (counts.get(cellKey(pack, cx + dx, cy + dy, cz + dz), 0) > 0) occupied++
    return occupied < LONE_MIN_NEIGHBOURS
  }
  for (let i = 0; i < keep.length; i++) {
    if (keep[i] !== FIRST) continue
    keep[i] = isLone(i) ? LONE : 1
    if (keep[i] === LONE) lone++
  }
  const mark = lone < points ? 0 : 1
  if (lone) for (let i = 0; i < keep.length; i++) if (keep[i] === LONE) keep[i] = mark
  return mark ? 0 : lone
}

// The box the solve spans: the per-axis `[lo, hi]` quantile range of a strided position
// sample, grown on every side by `margin` × the box's LARGEST side (a thin axis — a near-
// planar scene's z — must not get a margin of its own thinness, or its legitimate noise
// would fall outside). Returns { min:[3], max:[3] }.
export function robustBox(pos, { quantiles = [0.01, 0.99], margin = 0.25, sampleMax = 200000 } = {}) {
  const n = pos.length / 3
  const stride = Math.max(1, Math.ceil(n / sampleMax))
  const m = Math.ceil(n / stride)
  const lo = [0, 0, 0],
    hi = [0, 0, 0]
  const axis = new Float64Array(m)
  for (let d = 0; d < 3; d++) {
    let c = 0
    for (let i = 0; i < n; i += stride) axis[c++] = pos[i * 3 + d]
    const s = axis.subarray(0, c).sort()
    lo[d] = s[Math.min(c - 1, Math.floor(quantiles[0] * (c - 1)))]
    hi[d] = s[Math.min(c - 1, Math.ceil(quantiles[1] * (c - 1)))]
  }
  const grow = margin * Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
  return { min: lo.map((v) => v - grow), max: hi.map((v) => v + grow) }
}

// Median nearest-neighbour distance over a strided sample of ≤ `sampleMax` points — the
// input spacing, for a cloud that has no fusion merge cell (an imported cloud). A chained
// voxel hash at a trial cell; the cell doubles until most samples find a neighbour within
// their 27-cell neighbourhood. Zero-distance duplicates are skipped. 0 for < 2 points.
export function estimatePointSpacing(pos, sampleMax = 20000) {
  const n = pos.length / 3
  if (n < 2) return 0
  const box = boxOf(pos)
  // Surface assumption: N points over the two largest extents' area.
  const ext = box.max.map((v, d) => v - box.min[d]).sort((a, b) => b - a)
  let cell = Math.sqrt(Math.max(ext[0] * ext[1], ext[0] * ext[0] * 1e-12) / n)
  if (!(cell > 0)) return 0
  const stride = Math.max(1, Math.floor(n / sampleMax))
  for (let attempt = 0; attempt < 8; attempt++, cell *= 2) {
    const pack = packingOf(box, cell)
    const inv = 1 / cell
    // Up to one cell per point: typed, since an imported cloud can pass a Map's 2^24.
    const head = pack.packed ? createCellIndex(Math.min(n, 1 << 22)) : mapIndex()
    const next = localArray(Int32Array, n)
    const keyOf = (i) =>
      cellKey(
        pack,
        Math.floor(pos[i * 3] * inv) - pack.bx,
        Math.floor(pos[i * 3 + 1] * inv) - pack.by,
        Math.floor(pos[i * 3 + 2] * inv) - pack.bz,
      )
    for (let i = 0; i < n; i++) {
      const k = keyOf(i)
      next[i] = head.get(k, -1)
      head.set(k, i)
    }
    const found = []
    let sampled = 0
    for (let i = 0; i < n; i += stride) {
      sampled++
      const cx = Math.floor(pos[i * 3] * inv) - pack.bx
      const cy = Math.floor(pos[i * 3 + 1] * inv) - pack.by
      const cz = Math.floor(pos[i * 3 + 2] * inv) - pack.bz
      let best = Infinity
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            const ix = cx + dx,
              iy = cy + dy,
              iz = cz + dz
            if (ix < 0 || iy < 0 || iz < 0 || ix >= pack.nx || iy >= pack.ny || iz >= pack.nz) continue
            for (let j = head.get(cellKey(pack, ix, iy, iz), -1); j >= 0; j = next[j]) {
              if (j === i) continue
              const ex = pos[j * 3] - pos[i * 3],
                ey = pos[j * 3 + 1] - pos[i * 3 + 1],
                ez = pos[j * 3 + 2] - pos[i * 3 + 2]
              const d2 = ex * ex + ey * ey + ez * ez
              if (d2 > 0 && d2 < best) best = d2
            }
          }
      // Only a neighbour within one cell is guaranteed to be the true nearest.
      if (best <= cell * cell) found.push(Math.sqrt(best))
    }
    if (found.length >= 0.8 * sampled) {
      found.sort((a, b) => a - b)
      return found[found.length >> 1]
    }
  }
  return cell
}

// The octree depth actually solved: the requested one, lowered when its leaves would be
// finer than `minLeafSpacings` input spacings (they resolve nothing and each extra level
// costs ~4× the solve), never below `minDepth` (or the request, if that is lower).
// Returns { depth, needed } — `needed` is the depth the spacing supports.
export function resolveMeshDepth(requested, extent, spacing, { minLeafSpacings = 1, minDepth = 5 } = {}) {
  const req = requested >>> 0
  if (!(extent > 0) || !(spacing > 0)) return { depth: req, needed: req }
  const needed = Math.max(1, Math.ceil(Math.log2(extent / (minLeafSpacings * spacing))))
  return { depth: Math.max(Math.min(req, needed), Math.min(req, minDepth)), needed }
}

// The crate's cleanup statistics (`MeshStats::to_vec` order) as named fields; null in,
// null out.
export function parseMeshStats(v) {
  if (!v || v.length < 11) return null
  return {
    extractedTris: v[0],
    distanceRemovedTris: v[1],
    densityRemovedTris: v[2],
    holesFilled: v[3],
    holeTris: v[4],
    components: v[5],
    componentsDropped: v[6],
    componentDroppedTris: v[7],
    keptTris: v[8],
    medianSupport: v[9],
    leafWidth: v[10],
  }
}

// The triangles a depth-`depth` solve makes from a cloud of `count` points at input
// spacing `spacing` over the longest extent `extent`. A fused cloud holds about one point
// per merge cell of surface, so the surface covers ≈ count·spacing², and the solve one
// leaf of it (extent / 2^depth) per sample; MESH_TUNING.trianglesPerLeaf of them each.
// Never more leaves than points. 0 when an input is unknown.
export function predictMeshTriangles(depth, { count, spacing, extent }, perLeaf = MESH_TUNING.trianglesPerLeaf) {
  if (!(count > 0) || !(spacing > 0) || !(extent > 0)) return 0
  const leaf = extent / 2 ** depth
  return Math.round(perLeaf * Math.min(count, count * (spacing / leaf) ** 2))
}

// The triangles a solve makes of an octree that was counted (meshMemory.js octreeLoad), before
// its floating pieces go. A surface has about the same nodes for each sample; a cloud thick
// with noise has more, and those make more triangles each.
export function solvedTriangles({ nodes, samples }, tuning = MESH_TUNING) {
  const noise = Math.max(0, nodes - tuning.nodesPerSample * samples)
  return Math.round(tuning.trianglesPerNode * nodes + tuning.trianglesPerNoiseNode * noise)
}

// Auto's octree is a `depth` and a `leafScale` (1 to 2): how many times larger than those of
// its depth the leaves are, by a larger cube around the same cloud. So its leaves can have any
// size, where a level less only doubles them. → `octree` with leaves `times` as large: twice the
// leaves of a depth are those of the depth above, and none are larger than those of the
// lowest depth of Auto.
export function withLargerLeaves({ depth, leafScale = 1 }, times) {
  const [lo] = MESH_TUNING.autoDepthRange
  let scale = leafScale * times
  for (; scale >= 2 && depth > lo; depth--) scale /= 2
  for (; scale < 1; depth++) scale *= 2
  return { depth, leafScale: depth > lo ? scale : 1 }
}

// The share of the best-supported piece's points below which a piece is dropped, for a mesh
// solved from `samples`. The larger the scene, the more leaves Auto has in it: they cut a tree
// crown off the ground around it, and that is less there than any share of the whole. So
// Auto's share is of at most `floaterLeaves` samples.
export function pieceShare({ removeFloaters, minPiecePct, depth, floaterLeaves = MESH_TUNING.floaterLeaves }, samples) {
  if (!removeFloaters) return 0
  return (Math.max(0, minPiecePct) / 100) * (depth > 0 ? 1 : Math.min(1, floaterLeaves / samples))
}

// Octree depth Auto (MESH_DEFAULTS.depth 0): the depth whose leaves are nearest
// `leafSpacings` input spacings (in octaves), within MESH_TUNING.autoDepthRange. Where the
// mesh it predicts passes `maxTriangles`, the leaves are larger by as much as that takes
// (withLargerLeaves). So a small block keeps the detail its cloud carries and a large one
// stops at a mesh the browser holds.
// → { depth, leafScale, leaf, triangles, limit: 'spacing' | 'triangles' | 'range' | 'unknown',
// wanted: the depth without that limit }
export function autoMeshDepth(
  { count, spacing, extent },
  { leafSpacings = MESH_DEFAULTS.leafSpacings, maxTriangles = MESH_DEFAULTS.maxTriangles } = {},
) {
  const [lo, hi] = MESH_TUNING.autoDepthRange
  if (!(count > 0) || !(spacing > 0) || !(extent > 0) || !(leafSpacings > 0)) {
    return {
      depth: MESH_TUNING.autoDepthFallback,
      leafScale: 1,
      leaf: 0,
      triangles: 0,
      limit: 'unknown',
      wanted: MESH_TUNING.autoDepthFallback,
    }
  }
  const at = ({ depth, leafScale }) => predictMeshTriangles(depth, { count, spacing, extent: extent * leafScale })
  const want = Math.round(Math.log2(extent / (leafSpacings * spacing)))
  let octree = { depth: Math.min(hi, Math.max(lo, want)), leafScale: 1 }
  const wanted = octree.depth
  let limit = wanted === want ? 'spacing' : 'range'
  if (octree.depth > lo && maxTriangles > 0 && at(octree) > maxTriangles) {
    // The leaf that makes just as many: the prediction falls with its square.
    const leaf = spacing * Math.sqrt((MESH_TUNING.trianglesPerLeaf * count) / maxTriangles)
    octree = withLargerLeaves(octree, (leaf * 2 ** octree.depth) / extent)
    limit = 'triangles'
  }
  return { ...octree, wanted, leaf: (extent / 2 ** octree.depth) * octree.leafScale, triangles: at(octree), limit }
}

// Auto's solve for a mesh of at most `maxTriangles`: the depth of `leafSpacings`, held to
// MESH_TUNING.solveMaxTriangles (to the limit, where that is larger) and not to the limit
// itself. The surface is then simplified to the limit (completeMesh): autoMeshDepth's
// result, its `triangles` those of the solve.
export function autoSolveDepth(
  basis,
  { leafSpacings = MESH_DEFAULTS.leafSpacings, maxTriangles = MESH_DEFAULTS.maxTriangles } = {},
) {
  return autoMeshDepth(basis, {
    leafSpacings,
    maxTriangles: Math.max(MESH_TUNING.solveMaxTriangles, maxTriangles || 0),
  })
}

// autoMeshDepth's inputs as prepareMesh will see them, for the dialog: `sample` is a
// strided sample of the points the run meshes (Region applied) standing for `count`
// points. Like the run it keeps what lies inside robustBox, and takes the longest extent
// of that. → { count, spacing, extent } (extent 0 for an empty sample)
export function meshDepthBasis(sample, { count, spacing = 0 } = {}) {
  const n = Math.floor(sample.length / 3)
  if (!n || !(count > 0)) return { count: 0, spacing, extent: 0 }
  const box = robustBox(sample, {
    quantiles: MESH_TUNING.robustQuantiles,
    margin: MESH_TUNING.robustMargin,
    sampleMax: MESH_TUNING.robustSampleMax,
  })
  const lo = [Infinity, Infinity, Infinity]
  const hi = [-Infinity, -Infinity, -Infinity]
  let kept = 0
  for (let i = 0; i < n; i++) {
    let inside = true
    for (let d = 0; d < 3; d++) {
      const v = sample[i * 3 + d]
      if (!(v >= box.min[d] && v <= box.max[d])) inside = false
    }
    if (!inside) continue
    kept++
    for (let d = 0; d < 3; d++) {
      const v = sample[i * 3 + d]
      if (v < lo[d]) lo[d] = v
      if (v > hi[d]) hi[d] = v
    }
  }
  const extent = kept ? Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) : 0
  return { count: Math.round((count * kept) / n), spacing, extent }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
const fmt = (v) => (Math.abs(v) >= 1e-2 && Math.abs(v) < 1e4 ? v.toFixed(3) : v.toExponential(2))

// The solve in tiles (meshTiles.js), in three steps so the tiles can run on several
// workers (workers/ops/mesh.js meshPrepare / meshTile / meshFinish): tileShare (what a tile
// worker needs: the samples, the grid and the plan, the solve's arguments and the scene's
// median support), solveMeshTile (one tile on the scene's grid, floaters kept — a piece a
// border cuts is none — with its own triangles and what it gives of its borders),
// stitchMeshTiles (the surface of the bands between the tiles made, the parts joined and
// the small pieces dropped over the whole). The result is the mesh in parseMeshBuffer's
// shape plus summed stats and { count, medianSupport } as `summary`.
export function tileShare(ctx, onLog = () => {}) {
  const { sub, grid, tiling, solveArgs } = ctx
  onLog(
    `Mesh: one solve over ${(sub.pos.length / 3).toLocaleString('en')} samples would need ≈ ` +
      `${(ctx.wholeBytes / 2 ** 30).toFixed(1)} GB — solving in ` +
      `${tiling.tiles.length} tiles (up to ${maxOf(tiling.tiles.map((t) => t.samples)).toLocaleString('en')} ` +
      `samples each, ${tiling.overlap} leaves of overlap, along ${'xyz'[tiling.axes[0]]}/${'xyz'[tiling.axes[1]]})`,
    'info',
    'Products',
  )
  // Every tile trims against the whole scene's median support, as one solve would.
  const medianSupport =
    solveArgs.densityRatio > 0 ? supportMedian(sub.pos, sub.wgt, grid.leaf * 2 ** TRIM_DENSITY_BACKOFF) : 0
  return { sub, grid, tiling, solveArgs, medianSupport }
}

// Tile `i` of `share` as a task a worker solves on its own: the tile's samples (its core
// and overlap, plain arrays to hand over) and the share without the whole sample set. A
// share posted with every tile was the run's samples copied once per tile (quarry at
// depth 11: 48 copies of 175 MB), garbage that piled up in workers busy in wasm.
export function tileTask(share, i) {
  const { sub, grid, tiling, solveArgs, medianSupport } = share
  return { index: i, input: tileInput(sub, tiling, tiling.tiles[i], grid), grid, tiling, solveArgs, medianSupport }
}

// The one solve over all of prepareMesh's samples as such a task, with the octree the plan
// counted of these samples on their own grid, so that the solver does not count it again. A
// tile has none: the plan only bounds it, from the columns of the whole scene's octree.
// `grid` only where the plan enlarged the leaves: else the solver makes the same grid itself.
export const wholeTask = ({ sub, solveArgs, load, grid, leafScale }) => ({
  whole: true,
  input: { pos: sub.pos, nrm: sub.nrm, wgt: sub.wgt },
  solveArgs,
  load,
  ...(leafScale > 1 && { grid }),
})

const gridArg = ({ origin, leaf }) => [...origin, leaf]

// What the solver gets for the task of the whole cloud.
export const wholeArgs = ({ input, solveArgs, load, grid }) => ({
  ...input,
  ...solveArgs,
  load,
  ...(grid && { grid: gridArg(grid) }),
})

// What the solver gets for a tile's task: its samples, on the scene's grid, the floaters
// kept (a piece a border cuts is none) and trimmed against the scene's median support.
export const tileArgs = ({ index, input, grid, tiling, solveArgs, medianSupport }) => ({
  ...input,
  ...solveArgs,
  minComponentShare: 0,
  medianSupport,
  grid: gridArg(grid),
  seam: seamArgs(tiling, tiling.tiles[index], grid),
  tile: { index, count: tiling.tiles.length },
})

// Reads the arrays that follow a mesh in the solver's buffer (crates/mesh), in order:
// `take(Type, length)`, and `count()` for a u32 that says how long the next ones are.
function after(bytes, { nVerts, nTris }) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let at = 8 + 12 * (nVerts + nTris)
  const take = (Type, length) => {
    const size = length * Type.BYTES_PER_ELEMENT
    const from = u8.byteOffset + at
    at += size
    return new Type(u8.buffer.slice(from, from + size))
  }
  const count = () => (at < u8.byteLength ? take(Uint32Array, 1)[0] : 0)
  return { take, count }
}

// A tile's buffer: its own triangles with the lattice edge of each vertex and the mark of
// each triangle for the hole filling, and what it gives of its borders (crates/mesh `Seam`),
// as the join takes them.
function tileResult(bytes) {
  const mesh = parseMeshBuffer(bytes)
  const { take, count } = after(bytes, mesh)
  const edges = take(Int32Array, 4 * mesh.nVerts)
  const mark = take(Uint8Array, mesh.nTris)
  const cells = count()
  return {
    part: { pos: mesh.pos, idx: mesh.idx, edges, mark },
    seam: { cells: take(Int32Array, 3 * cells), values: take(Float32Array, 8 * cells) },
  }
}

// The join's marching cubes of one slab (`marchFn`: crates/mesh `march_cells`) with the
// trim of the tiles, against the samples about it; its buffer read.
const marchOf = (marchFn, { sub, grid, tiling, solveArgs, medianSupport }) => {
  const { trimDist, densityRatio, nearKeep = 0, up } = solveArgs
  const samplesAbout = bandSamples(sub, tiling, grid)
  return ({ from, to, ...args }) => {
    const bytes = marchFn({
      ...args,
      ...samplesAbout(from, to),
      trim: [trimDist, densityRatio, medianSupport, nearKeep, ...(up ?? [0, 0, 0])],
    })
    const mesh = parseMeshBuffer(bytes)
    const { take } = after(bytes, mesh)
    return { ...mesh, edges: take(Int32Array, 4 * mesh.nVerts), mark: take(Uint8Array, mesh.nTris) }
  }
}

// A task solved: { part: the tile's own triangles, seam: what it gives of its borders,
// stats: the solver's stats }, or { solved } for the whole (parseMeshBuffer's shape with
// the stats).
export function solveTask(task, poissonFn) {
  if (task.whole) {
    const out = poissonFn(wholeArgs(task))
    return { solved: { ...parseMeshBuffer(out?.bytes ?? out), stats: parseMeshStats(out?.stats) } }
  }
  const out = poissonFn(tileArgs(task))
  return { ...tileResult(out?.bytes ?? out), stats: parseMeshStats(out?.stats) }
}

// Tile `i` of `share`, as solveTask gives it.
export function solveMeshTile(share, i, poissonFn) {
  return solveTask(tileTask(share, i), poissonFn)
}

// The tiles' results, in tile order, joined into one mesh. `join`: { march, fill }, the
// crate's part of it, and `failed(err)` → the error to throw where the join stops.
export function stitchMeshTiles(share, results, join, onLog = () => {}) {
  try {
    return joinedMesh(share, results, join, onLog)
  } catch (err) {
    throw join.failed?.(err) ?? err
  }
}

function joinedMesh(share, results, join, onLog) {
  const { sub, grid, tiling, solveArgs, medianSupport } = share
  const nT = tiling.tiles.length
  const sum = { extractedTris: 0, distanceRemovedTris: 0 }
  for (const { stats: st } of results) if (st) for (const k of Object.keys(sum)) sum[k] += st[k]
  const between = joinSeams(
    results.map((r) => r.seam),
    tiling,
    grid,
    marchOf(join.march, share),
  )
  // The tiles' arrays are let go once they are read: together they are the largest thing
  // the join holds.
  for (const r of results) r.seam = null
  const joined = stitchTiles([...results.map((r) => r.part), ...between])
  for (const r of results) r.part = null
  // The holes the trim opened are filled on the whole surface, as in one solve.
  const { holes, held } = join.fill(joined, solveArgs.holeAreaRatio)
  let holeTris = 0,
    trimmed = 0
  for (let t = 0; t < held.length; t++)
    if (joined.mark[t]) {
      if (held[t]) holeTris++
      else trimmed++
    }
  const filled = someTriangles(joined.pos, joined.idx, held)
  // Two leaves, as the crate: a sample on the surface is within a leaf of a vertex.
  const minShare = solveArgs.minComponentShare
  const pieces =
    minShare > 0
      ? dropSmallPieces(filled.pos, filled.idx, minShare, {
          samples: sub.pos,
          weights: sub.wgt,
          reach: 2 * grid.leaf,
        })
      : null
  const { pos, idx } = pieces ?? filled
  onLog(
    `Mesh: ${nT} tiles joined, ${between.reduce((s, m) => s + m.idx.length / 3, 0).toLocaleString('en')} triangles of them in the bands ` +
      'between them, made from both sides' +
      (medianSupport ? `; trimmed against the scene's median support ${fmt(medianSupport)}` : ''),
    'info',
    'Products',
  )
  const stats = {
    ...sum,
    densityRemovedTris: trimmed,
    holesFilled: holes,
    holeTris,
    components: pieces?.pieces ?? 0,
    componentsDropped: pieces?.dropped ?? 0,
    componentDroppedTris: pieces?.droppedTris ?? 0,
    keptTris: idx.length / 3,
    medianSupport,
    leafWidth: grid.leaf,
  }
  return {
    nVerts: pos.length / 3,
    nTris: idx.length / 3,
    pos,
    idx,
    stats,
    summary: { count: nT, medianSupport },
  }
}

// All tiles in this worker, one after another.
function solveTiled(ctx, poissonFn, join, onLog) {
  const share = tileShare(ctx, onLog)
  const results = share.tiling.tiles.map((_, i) => solveMeshTile(share, i, poissonFn))
  return stitchMeshTiles(share, results, join, onLog)
}

// Generate a triangle mesh from a flat dense cloud via screened Poisson. `poissonFn` is
// the injected solver: `poissonFn({ pos, nrm, wgt, depth, screening, trimDist,
// densityRatio, holeAreaRatio, minComponentShare }) → { bytes, stats }` (the worker wires
// the staged wasm `PoissonMesher`; tests pass a stub), with `poissonFn.join` for a solve in
// tiles (stitchMeshTiles' `join`). `dense` is { count, pos (Float32 or
// Float64, 3N), col?, nrm (3N) }. `settings.mergeCell` is the fusion merge cell — the
// cloud's sample spacing — when the cloud has one; otherwise it is estimated.
//
// Input conditioning, in order, each step logged with its inputs:
//   1. spacing (merge cell, or the median nearest-neighbour distance);
//   2. robust extent — stragglers far outside the object leave the solve, so they can't
//      coarsen every octree leaf;
//   3. depth — the requested depth, lowered when its leaves would be finer than the
//      spacing (a wasted ~4× per level);
//   4. stray-point pre-filter at two leaves (each lone stray costs ~125 octree nodes);
//   5. voxel subsample to ~one sample per leaf, carrying each sample's support count,
//      relative to a local origin (an imported cloud's projected coordinates would lose
//      decimetres in f32).
// The solve then trims unsupported surface, refills small holes and drops floating
// pieces (crates/mesh `MeshOptions`). Returns { nVerts, count /* triangles */, pos, idx,
// col, summary } — `pos` keeps the source's precision (Float64 in ⇒ Float64 out) and
// `summary` is the run record persisted with the mesh. Errors loudly if nrm is missing.
export function generateMesh(dense, poissonFn, settings = {}, onLog = () => {}) {
  return solveMesh(dense, prepareMesh(dense, settings, onLog), poissonFn, onLog)
}

// generateMesh after prepareMesh: the solve (tiled where the plan says) and the mesh.
export function solveMesh(dense, ctx, poissonFn, onLog = () => {}) {
  const tSolve = now()
  const solved = ctx.tiling
    ? solveTiled(ctx, poissonFn, poissonFn.join, onLog)
    : solveTask(wholeTask(ctx), poissonFn).solved
  return completeMesh(dense, ctx, solved, now() - tSolve, onLog)
}

// generateMesh's input conditioning (steps 1–5 above) and its plan: the solve's arguments,
// the scene's leaf grid and, when one solve would not fit, the tiles. "Fit" is by
// `settings.oneSolveBytes` and by all the step may take, `stepBytes`, of which the input
// takes `inputBytes`; `memory64`: there is a 64-bit solver. Returns the context wholeTask /
// tileShare and completeMesh read.
export function prepareMesh(dense, settings = {}, onLog = () => {}) {
  if (!dense || !dense.pos || !(dense.count > 0)) throw new Error('generateMesh: empty dense cloud')
  if (!dense.nrm || dense.nrm.length < dense.count * 3) {
    throw new Error('generateMesh: dense cloud has no per-point normals — build it again or estimate its normals')
  }
  const cfg = { ...MESH_DEFAULTS, ...MESH_TUNING, ...settings }
  const t0 = now()
  const n0 = dense.count

  // 1. Spacing.
  let spacing = settings.mergeCell > 0 ? settings.mergeCell : 0
  let spacingSource = 'merge cell'
  if (!spacing) {
    spacing = estimatePointSpacing(dense.pos, cfg.spacingSampleMax)
    spacingSource = 'estimated'
    onLog(
      `Mesh: input spacing ${fmt(spacing)} — median nearest-neighbour distance over ≤ ` +
        `${cfg.spacingSampleMax.toLocaleString('en')} points (this cloud has no fusion merge cell)`,
      'info',
      'Products',
    )
  }
  if (!(spacing > 0)) {
    spacing = 1
    spacingSource = 'fallback'
    onLog('Mesh: could not estimate the input spacing — using 1 world unit', 'warn', 'Products')
  }

  // 2. Robust extent.
  const box = robustBox(dense.pos, {
    quantiles: cfg.robustQuantiles,
    margin: cfg.robustMargin,
    sampleMax: cfg.robustSampleMax,
  })
  // The points the solve reads, by a mark each: a copy of what stays would be a second
  // cloud beside the one kept for the colours.
  const { pos: srcPos } = dense
  const keep = new Uint8Array(n0)
  let srcCount = 0
  {
    for (let i = 0; i < n0; i++) {
      const x = dense.pos[i * 3],
        y = dense.pos[i * 3 + 1],
        z = dense.pos[i * 3 + 2]
      if (
        x >= box.min[0] &&
        x <= box.max[0] &&
        y >= box.min[1] &&
        y <= box.max[1] &&
        z >= box.min[2] &&
        z <= box.max[2]
      ) {
        keep[i] = 1
        srcCount++
      }
    }
    if (srcCount < n0) {
      onLog(
        `Mesh: left ${(n0 - srcCount).toLocaleString('en')} far stragglers out of the solve — outside the ` +
          `${cfg.robustQuantiles.map((q) => `${q * 100}`).join('–')} % box grown by ${cfg.robustMargin * 100} %`,
        'info',
        'Products',
      )
    }
  }
  const solid = { keep, box: boxOf(srcPos, keep), count: srcCount }
  const extent = extentOf(solid.box)

  // 3. Depth: Auto from the cloud (autoSolveDepth), or the one set; `planOctree` is the
  // coarser one a memory plan tries in its place ({ depth, leafScale }: withLargerLeaves).
  // Auto's surface is then simplified to the triangle limit, while a depth set by hand is
  // the mesh asked for.
  const fixed = cfg.depth > 0 ? cfg.depth >>> 0 : 0
  const auto = fixed ? null : autoSolveDepth({ count: srcCount, spacing, extent }, cfg)
  const simplifyTo = fixed ? 0 : cfg.maxTriangles
  const { depth: requested, leafScale = 1 } = cfg.planOctree ?? auto ?? { depth: fixed }
  const { depth: supported, needed } = resolveMeshDepth(requested, extent * leafScale, spacing, cfg)
  // A planOctree was chosen after this line, and said why.
  if (auto && !cfg.planOctree) {
    const why =
      auto.limit === 'triangles'
        ? `the solve held to ≤ ${Math.max(MESH_TUNING.solveMaxTriangles, cfg.maxTriangles).toLocaleString('en')} triangles`
        : auto.limit === 'unknown'
          ? 'the spacing or extent is unknown'
          : auto.limit === 'range'
            ? `within depths ${MESH_TUNING.autoDepthRange.join('–')}`
            : `leaves of about ${cfg.leafSpacings} point spacings`
    onLog(
      `Mesh: Auto octree depth ${auto.depth} — leaves ${fmt(auto.leaf)} (${(auto.leaf / spacing).toFixed(1)} ` +
        `point spacings), ≈ ${auto.triangles.toLocaleString('en')} triangles to solve` +
        (simplifyTo > 0 ? `, simplified to at most ${simplifyTo.toLocaleString('en')}` : '') +
        `; ${why}`,
      'info',
      'Products',
    )
  }
  if (supported < requested) {
    onLog(
      `Mesh: octree depth ${requested} → ${supported} — leaves at depth ${requested} would be finer than the ` +
        `input spacing (${fmt(extent)} extent / ${fmt(spacing)} spacing supports depth ${needed})`,
      'info',
      'Products',
    )
  }
  const predicted = predictMeshTriangles(supported, { count: srcCount, spacing, extent })
  if (fixed && predicted > MESH_TUNING.warnTriangles) {
    onLog(
      `Mesh: depth ${supported} makes ≈ ${predicted.toLocaleString('en')} triangles from this cloud — more than a ` +
        `browser tab holds comfortably; the run may stop out of memory`,
      'warn',
      'Products',
    )
  }

  // 4 and 5. The input thinned to the leaves, and the octree its samples fill. That says what
  // the solve makes better than the area does (a thick cloud, a noisy object's, fills far
  // more), so Auto's leaves are those with which it holds the same cap.
  const solveCap = Math.max(MESH_TUNING.solveMaxTriangles, cfg.maxTriangles || 0)
  const start = { depth: supported, leafScale }
  const finest =
    auto?.limit === 'triangles' && !cfg.planOctree
      ? { depth: resolveMeshDepth(auto.wanted, extent, spacing, cfg).depth, leafScale: 1 }
      : start
  const most = fixed ? Infinity : solveCap
  const octreeOf = (points, tried) => octreeOfCloud(dense, points, tried, { extent, spacing, cfg })
  const tell = (trial, of) =>
    onLog(
      `Mesh: leaves of ${fmt(trial.leaf)} would make about ${trial.triangles.toLocaleString('en')} triangles, by ${of}`,
      'debug',
      'Products',
    )
  // Every trial reads the cloud again, for seconds where it is large: a part of it shows first
  // about where the leaves are.
  const near =
    fixed || cfg.planOctree
      ? start
      : octreeNear(start, finest, partOctree(dense.pos, solid, start, { extent, cfg, octreeOf, tell }), most)
  const { octree, made } = octreeWithin(
    near,
    finest,
    (tried) => {
      const whole = octreeOf(solid, tried)
      tell(whole, 'the whole cloud')
      return whole
    },
    most,
  )
  const { depth } = octree
  const { leaf, lone, origin, sub, inCell, thin, grid, triangles } = made
  if (octree !== start) {
    onLog(
      `Mesh: leaves of ${fmt(leaf)} (${(leaf / spacing).toFixed(1)} point spacings), octree depth ${depth}: ` +
        `${made.load.nodes.toLocaleString('en')} octree nodes, about ` +
        `${triangles.toLocaleString('en')} triangles to solve ` +
        `(at most ${solveCap.toLocaleString('en')})`,
      'info',
      'Products',
    )
  }
  srcCount -= lone
  if (lone) {
    onLog(
      `Mesh: removed ${lone.toLocaleString('en')} isolated points before the solve ` +
        `(cells of ${cfg.isolatedCellLeaves} leaves, ${fmt(leaf * cfg.isolatedCellLeaves)})`,
      'info',
      'Products',
    )
  }
  const inCount = sub.pos.length / 3
  if (thin && inCount < srcCount) {
    onLog(
      `Mesh: subsampled input ${srcCount.toLocaleString('en')} → ${inCount.toLocaleString('en')} points ` +
        `(≈1 per leaf cell, ${fmt(inCell)}; each carries its point count as support) — colour still from the ` +
        'full cloud',
      'info',
      'Products',
    )
  }

  // Cleanup parameters. The distance trim's proximity set IS the subsampled input, so its
  // radius scales with that input's spacing, not the dense GSD.
  const sampleCell = thin ? Math.max(spacing, inCell) : spacing
  const densityRatio = cfg.trimRatio?.[cfg.trim] ?? 0
  const holeAreaRatio = cfg.fillHoles && densityRatio > 0 ? cfg.holeAreaRatio : 0
  const minComponentShare = pieceShare(cfg, inCount)
  const trimDist = cfg.distanceTrim > 0 ? cfg.distanceTrim * sampleCell : 0
  // Ground that few photos see, as at the edges of a flight, has too little support for the
  // trim, whose cell shrinks with the leaf. Where the scene states its vertical (cfg.up),
  // Auto keeps such surface near its samples and within their outline (crates/mesh
  // near_keep).
  // Gentle trimming only: Strong is asked to remove thinly observed surface.
  const nearKeep = !fixed && cfg.trim === 'gentle' && cfg.up ? cfg.trimKeepLeaves * leaf : 0
  onLog(
    `Mesh: Poisson over ${inCount.toLocaleString('en')} points — depth ${depth} (leaf ${fmt(leaf)}), ` +
      `screening ${cfg.screening}; trim ${cfg.trim}${densityRatio ? ` (support < ${densityRatio} × median)` : ''}, ` +
      `fill holes ${holeAreaRatio ? `≤ ${holeAreaRatio * 100} % of the surrounding piece` : 'off'}, ` +
      `floaters ${minComponentShare ? `< ${Number((100 * minComponentShare).toPrecision(2))} % of the main support` : 'kept'}` +
      (nearKeep ? `, thinly covered ground kept within ${fmt(nearKeep)} of its points` : '') +
      (trimDist ? `, distance trim ${fmt(trimDist)}` : ''),
    'info',
    'Products',
  )

  const solveArgs = {
    depth,
    screening: cfg.screening,
    trimDist,
    densityRatio,
    holeAreaRatio,
    minComponentShare,
    nearKeep,
    up: nearKeep ? cfg.up : null,
  }
  // What the step holds beside the solves: the input it was handed, and the samples here
  // and on their way to the solver. Of the rest, the solves leave room for the join, the
  // simplification and the colouring that follow them (`finish`).
  const { axes, loadIn, ...load } = made.load // plain numbers, for the solver
  const heldBytes = (cfg.inputBytes ?? 0) + 2 * (sub.pos.byteLength + sub.nrm.byteLength + sub.wgt.byteLength)
  // Over a pool the solver's heaps are given up before that, with one worker they are not:
  // the plan takes both at once, as the tiles it cuts must not depend on the workers.
  const after = (banded = 0) => finishBytes(triangles * cfg.solvedTrianglesMargin, simplifyTo, banded)
  const finish = after()
  const stepRoom = (cfg.stepBytes ?? Infinity) - heldBytes
  const roomBytes = Math.max(1, stepRoom - finish)
  const trims = { open: isOpen(solveArgs) }
  const bytesFor = (l) => solverFor(l, cfg.memory64, trims).bytes
  const oneBytes = bytesFor(load)
  // The outline of the kept ground is closed by trimKeepLeaves, so what a tile says of its
  // core depends on samples twice as far out, and on one cell of the outline; it is seen
  // along the vertical, the tiles are cut across two axes, so where the vertical leans from
  // the third, a sample far above or below a place lies that far beside it (at most as much
  // again). The narrowest tile stays as wide as without it.
  const reach = 2 * cfg.trimKeepLeaves + 2
  const overlapCells = nearKeep
    ? Math.max(cfg.tileOverlapCells, reach + Math.min(reach, leanCells(cfg.up, axes, grid)))
    : cfg.tileOverlapCells
  // The solves in `room`: one, or tiles.
  const solvesWithin = (room) => {
    const oneSolveBytes = Math.min(cfg.oneSolveBytes, room)
    const tiling =
      cfg.tiles === 'off'
        ? null
        : planMeshTiles(sub.pos, grid, made.load, {
            bytesFor,
            oneSolveBytes,
            heapTarget: Math.min(cfg.tileHeapBytes, room),
            overlapCells,
            minCoreOverlaps: (cfg.tileMinCoreOverlaps * cfg.tileOverlapCells) / overlapCells,
          })
    const fits = !!tiling || oneBytes <= oneSolveBytes
    const largest = tiling ? maxOf(tiling.tiles.map((t) => t.bytes)) : oneBytes
    return { oneSolveBytes, tiling, fits, largest, finish: tiling ? after(bandCount(sub.pos, tiling, grid)) : finish }
  }
  let solves = solvesWithin(roomBytes)
  // The join of the tiles holds what grows with their borders: tiles that leave no room for
  // that are planned for as much less.
  const borders = solves.finish - finish
  if (borders && solves.largest > roomBytes - borders) solves = solvesWithin(Math.max(1, roomBytes - borders))
  const { oneSolveBytes, tiling, fits, largest } = solves
  // Whether it is only what follows the solves that the step does not hold.
  const without = !fits && solvesWithin(Math.max(1, stepRoom))
  // What the threaded solver takes beside the heap of a solve over the whole cloud
  // (`settings.threadBytes`, workers/ops/meshThreads.js). It is reserved where the step and a
  // 32-bit heap have room for it, and changes nothing else of the plan.
  const threadBytes =
    !tiling &&
    solverFor(load, cfg.memory64, trims).bits === 32 &&
    oneBytes + (cfg.threadBytes ?? 0) <= Math.min(oneSolveBytes, HEAP32_BYTES)
      ? (cfg.threadBytes ?? 0)
      : 0
  return {
    cfg,
    t0,
    n0,
    spacing,
    spacingSource,
    requestedDepth: fixed || 'auto',
    simplifyTo,
    depth,
    leaf,
    leafScale: octree.leafScale,
    origin,
    sub,
    inCount,
    densityRatio,
    holeAreaRatio,
    minComponentShare,
    trimDist,
    solveArgs,
    grid,
    load,
    tiling,
    // The memory plan: the largest solve and whether the step holds it, what one solve over
    // the whole would take, and whether only the step's memory made it tiles.
    solveBytes: tiling ? largest : oneBytes + threadBytes,
    fits,
    wholeBytes: Number.isFinite(oneBytes) ? oneBytes : poissonHeapBytes(load, 32, trims),
    // What the threads of a tile solved alone take beside it (a whole solve's are in
    // `solveBytes`).
    tileThreadBytes: tiling ? (cfg.threadBytes ?? 0) : 0,
    tiledForMemory: !!tiling && oneBytes <= cfg.oneSolveBytes,
    heldBytes,
    roomBytes,
    // After the solves: the join, the simplification, the colours.
    finishBytes: solves.finish,
    // Where only that does not fit: what the step would have to hold with it. Else 0.
    finishShortBytes: without?.fits ? heldBytes + without.largest + without.finish : 0,
  }
}

// The points `solid` marks ({ keep, box, count }) without the strays among the leaves of
// `octree`, thinned to about one sample a leaf with its number of points as its support,
// relative to a local origin, and the octree they fill. → { leaf, lone (the strays left out),
// origin, inCell (the cell of a sample), thin (whether that is wider than the spacing),
// sub: { pos, nrm, wgt }, grid (poissonGrid), load (octreeLoad), triangles (solvedTriangles) }
function octreeOfCloud({ pos, nrm }, solid, { depth, leafScale }, { extent, spacing, cfg }) {
  const leaf = extent > 0 ? (extent / Math.pow(2, depth)) * leafScale : 0
  let { keep, box } = solid
  let lone = 0
  if (cfg.isolatedCellLeaves > 0 && leaf > 0 && solid.count > 0) {
    keep = keep.slice()
    lone = maskIsolated(pos, keep, leaf * cfg.isolatedCellLeaves, box)
    if (lone) box = boxOf(pos, keep)
  }
  const origin = box.min.map((v, d) => (v + box.max[d]) / 2)
  const inCell = meshInputCell(extentOf(box), depth, cfg.inputLeafCellsPerPoint) * leafScale
  const thin = inCell > spacing * 1.01
  const sub = subsampleForMesh(pos, nrm, thin ? inCell : 0, origin, keep, box)
  const grid = poissonGrid(sub.pos, depth, leafScale)
  const load = octreeLoad(sub.pos, grid, depth)
  return { leaf, lone, origin, inCell, thin, sub, grid, load, triangles: solvedTriangles(load, cfg) }
}

// What the whole cloud makes of an octree, estimated from an eighth of it: whole blocks of
// `blockLeaves` leaves of `start`, evenly over the scene. Single points would not do, as the
// octree is of the cells that hold one. → (octree) => the triangles, for octreeNear.
function partOctree(pos, { keep, box, count }, start, { extent, cfg, octreeOf, tell }) {
  const PARTS = 8
  const width = (cfg.blockLeaves * extent * start.leafScale) / 2 ** start.depth
  const at = (i, d) => Math.floor((pos[i * 3 + d] - box.min[d]) / width)
  const part = { keep: keep.slice(), box, count }
  for (let i = 0; i < keep.length; i++) {
    // One of eight in every row of blocks, along any axis.
    if (!keep[i] || (at(i, 0) + 3 * at(i, 1) + 5 * at(i, 2)) % PARTS === 0) continue
    part.keep[i] = 0
    part.count--
  }
  return (tried) => {
    const { leaf, load } = octreeOf(part, tried)
    // The nodes reach two cells past each side of a block.
    const rim = (1 + (4 * leaf) / width) ** 2
    const triangles = PARTS * solvedTriangles({ nodes: load.nodes / rim, samples: load.samples }, cfg)
    tell({ leaf, triangles }, 'an eighth of the cloud')
    return triangles
  }
}

const sizeOf = ({ depth, leafScale }) => leafScale / 2 ** depth
// The fewest triangles that are near enough to `most`.
const leastOf = (most) => (1 - MESH_TUNING.leafSlack) * most

// The octree, no finer than `finest`, that should make just under `most` triangles where
// `octree` makes `triangles`: to the middle of what will do, and past the limit by 1 % at
// least, so that a search ends.
function nextOctree(octree, finest, triangles, most, power) {
  const times = (Math.max(1, triangles) / ((leastOf(most) + most) / 2)) ** (1 / power)
  const next = withLargerLeaves(octree, triangles > most ? Math.max(1.01, times) : times)
  return sizeOf(next) > sizeOf(finest) ? next : finest
}

// The octree to start octreeWithin from, by the `estimate` of its triangles: one step from
// `start`, as no estimate is nearer than that step, and a second where the first was long.
function octreeNear(start, finest, estimate, most) {
  const LONG = 1.5
  let octree = start
  for (let step = 1; step <= 2; step++) {
    const triangles = estimate(octree)
    if (triangles <= most && (triangles >= leastOf(most) || octree === finest)) break
    octree = nextOctree(octree, finest, triangles, most, MESH_TUNING.leafPower)
    if (triangles < LONG * most && triangles > most / LONG) break
  }
  return octree
}

// → { octree, made: madeOf(octree) } with the smallest leaves whose octree makes at most `most`
// triangles, to within leafSlack of it: `finest` where that does, as no leaves are smaller
// than those. `start` is the first trial. The triangles fall with the leaf to a power that is
// lower the thicker the cloud: leafPower for the first step, that of the last two trials then.
// The count is not even in the leaf, so after leafTrials the finest that held the limit is
// taken; only where none did yet are there more, each with larger leaves.
export function octreeWithin(start, finest, madeOf, most) {
  const { leafPower, leafTrials, autoDepthRange } = MESH_TUNING
  let octree = start
  let made = madeOf(octree)
  let power = leafPower
  let best = null
  for (let trial = 1; ; trial++) {
    const { triangles } = made
    const over = triangles > most
    if (!over && !(best?.made.triangles >= triangles)) best = { octree, made }
    if (over ? octree.depth <= autoDepthRange[0] : triangles >= leastOf(most) || octree === finest)
      return { octree, made }
    if (best && trial >= leafTrials) return best
    const size = sizeOf(octree)
    octree = nextOctree(octree, finest, triangles, most, power)
    made = madeOf(octree)
    const fall = Math.log(triangles / made.triangles) / Math.log(sizeOf(octree) / size)
    if (fall > 1 && fall < 3) power = fall
  }
}

// How many whole cells a sample can lie beside the place under it seen along `up`, over the
// height of the grid across the tiles' axes `axes`. A part of a cell is no shift: the model of
// a georeferenced project stands a fraction of a degree off, and a leaf more of overlap would
// cut the same surface into other tiles.
function leanCells(up, axes, { origin, hi, leaf }) {
  const third = 3 - axes[0] - axes[1]
  const lean = Math.hypot(up[axes[0]], up[axes[1]]) / Math.abs(up[third])
  return Math.floor(((hi[third] - origin[third]) / leaf) * lean)
}

// The solved surface ({ nVerts, nTris, pos, idx }) with at most `target` triangles, by
// quadric edge collapse (meshDecimate.js: open borders stay, nothing closes or folds);
// as it is where it has no more, or `target` is 0.
function simplifySurface(solved, target, onLog) {
  if (!(target > 0) || !(solved.nTris > target)) return solved
  const t0 = now()
  const { mesh, stats } = decimateMesh(
    { nVerts: solved.nVerts, count: solved.nTris, pos: solved.pos, idx: solved.idx },
    { targetTriangles: target },
    // Its warnings only: the line below says what it did.
    (line, level, source) => level === 'warn' && onLog(`Mesh: ${line}`, level, source),
  )
  onLog(
    `Mesh: simplified ${solved.nTris.toLocaleString('en')} solved triangles to ${mesh.count.toLocaleString('en')} ` +
      `(largest error ${fmt(stats.maxError)}) in ${((now() - t0) / 1000).toFixed(1)}s`,
    'info',
    'Products',
  )
  return { nVerts: mesh.nVerts, nTris: mesh.count, pos: mesh.pos, idx: mesh.idx }
}

// The solved surface ({ nVerts, nTris, pos, idx, stats, summary? }, relative to the
// input's origin) back in the source frame, coloured, with its run record: the end of
// generateMesh, wherever the solve ran.
export function completeMesh(dense, ctx, solved, solveMs, onLog = () => {}) {
  const { cfg, t0, n0, spacing, spacingSource, depth, leaf, origin, inCount } = ctx
  const { densityRatio, holeAreaRatio, minComponentShare, trimDist } = ctx
  const tilesSummary = solved.summary ?? null
  const { stats } = solved
  const solvedTriangles = solved.nTris
  onLog(
    `Mesh: the solve made ${solved.nVerts.toLocaleString('en')} vertices / ${solvedTriangles.toLocaleString('en')} triangles in ` +
      `${(solveMs / 1000).toFixed(1)}s`,
    solved.nVerts > 0 ? 'info' : 'warn',
    'Products',
  )
  if (stats) {
    onLog(
      `Mesh: cleanup — extracted ${stats.extractedTris.toLocaleString('en')} tris; trimmed ` +
        `${stats.densityRemovedTris.toLocaleString('en')} unsupported` +
        (stats.distanceRemovedTris ? ` + ${stats.distanceRemovedTris.toLocaleString('en')} far` : '') +
        `; refilled ${pluralize(stats.holesFilled, 'hole')} (${stats.holeTris.toLocaleString('en')} tris); dropped ` +
        `${stats.componentsDropped} of ${pluralize(stats.components, 'piece')} (${stats.componentDroppedTris.toLocaleString('en')} tris)`,
      'info',
      'Products',
    )
  }

  const { nVerts, nTris, pos: rel, idx } = simplifySurface(solved, ctx.simplifyTo, onLog)

  const summary = {
    sourceCount: n0,
    inputCount: inCount,
    spacing,
    spacingSource,
    requestedDepth: ctx.requestedDepth,
    depth,
    leaf,
    screening: cfg.screening,
    trim: cfg.trim,
    densityRatio,
    holeAreaRatio,
    minComponentShare,
    trimDist,
    stats,
    solvedTriangles,
    ...(tilesSummary ? { tiles: tilesSummary } : {}),
    solveMs: Math.round(solveMs),
    totalMs: 0,
  }
  if (nVerts === 0 || nTris === 0) {
    summary.totalMs = Math.round(now() - t0)
    return { nVerts: 0, count: 0, pos: new Float32Array(0), idx: new Uint32Array(0), col: null, summary }
  }

  // Back to the source frame, at the source's precision.
  const pos = new (dense.pos instanceof Float64Array ? Float64Array : Float32Array)(nVerts * 3)
  for (let v = 0; v < nVerts; v++) {
    pos[v * 3] = rel[v * 3] + origin[0]
    pos[v * 3 + 1] = rel[v * 3 + 1] + origin[1]
    pos[v * 3 + 2] = rel[v * 3 + 2] + origin[2]
  }

  let col = null
  if (cfg.colorize && dense.col) {
    // Nearest dense point within ±1 merge cell first; a vertex further out (a refilled
    // hole, a smoothed crease) retries on a leaf-sized grid before falling back to gray.
    const fine = transferVertexColors(pos, dense, spacing, cfg)
    col = fine.col
    let misses = fine.misses
    const reach = Math.max(leaf, cfg.colorFallbackSpacings * spacing)
    if (misses && reach > spacing) {
      const coarse = transferVertexColors(pos, dense, reach, cfg)
      misses = 0
      for (let v = 0; v < nVerts; v++) {
        if (!fine.missed[v]) continue
        if (coarse.missed[v]) {
          misses++
          continue
        }
        col[v * 3] = coarse.col[v * 3]
        col[v * 3 + 1] = coarse.col[v * 3 + 1]
        col[v * 3 + 2] = coarse.col[v * 3 + 2]
      }
    }
    onLog(
      `Mesh: coloured ${(nVerts - misses).toLocaleString('en')}/${nVerts.toLocaleString('en')} vertices from the dense cloud` +
        (misses ? ` (${misses.toLocaleString('en')} gray fallback — no dense point nearby)` : ''),
      misses ? 'debug' : 'info',
      'Products',
    )
  }

  summary.totalMs = Math.round(now() - t0)
  return { nVerts, count: nTris, pos, idx, col, summary }
}
