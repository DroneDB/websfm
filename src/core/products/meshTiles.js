// Screened Poisson in tiles, for a scene too large for one solve's heap (plan D5,
// dev/planning/plan-dense-past-one-tab.md). Pure: plain arrays in and out.
//
// Every tile is solved on the scene's own leaf grid (crates/mesh `build_on_grid`, the
// grid the untiled solve would use: poissonGrid), so marching cubes puts each tile's
// vertices on the same lattice edges. A tile solves its core plus an overlap. Its
// implicit function is close to its neighbour's there, not the same: each solves the
// coarse levels from its own samples alone, and where the cloud is thick a small
// difference moves the surface by a good part of a leaf. So two surfaces cut apart at a
// border do not meet. A tile gives its triangles only of the cells at least SEAM_BLEND
// inside its core; in the band around a border it gives the values at the cells' corners
// (crates/mesh `Seam`), and the join brings them to one at each corner, passing from one
// tile's to the other's, and marches those cells itself (joinSeams). One value at each
// corner makes one surface, with no opening and no step, and the vertices at the band's
// edge are on the lattice edges of the tile beside it (stitchTiles). The overlap is wider
// than the band and the support field's reach (2√3 leaves), so the trim near a seam sees
// the same samples in both tiles. What the trim removes stays beside the surface, marked,
// until the holes are filled on the joined surface (crates/mesh `fill_holes`): a hole is
// judged whole, and a tile alone does not see one that crosses its border.
//
// Tiles are cut on a 2-D grid over the scene's two longest axes (an aerial scene's ground
// plane, a facade's face), by sample count, so each tile's solve fits `heapTarget`.

import { createCellIndex } from './cellIndex.js'
import { maxOf } from '../stats.js'

// The leaf grid the crate builds for `pos` at `depth` (crates/mesh PoissonBuilder::new):
// the samples' box loosened by one leaf, the leaf the largest extent / 2^depth. Computed
// in doubles from the same f32 samples, so it is the crate's grid exactly. `leafScale`: larger
// leaves by this factor, so the same octree over a larger cube.
export function poissonGrid(pos, depth, leafScale = 1) {
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = pos[i + k]
      if (v < lo[k]) lo[k] = v
      if (v > hi[k]) hi[k] = v
    }
  }
  const ext = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])
  const leaf = (ext / Math.pow(2, depth)) * leafScale
  return { origin: [lo[0] - leaf, lo[1] - leaf, lo[2] - leaf], leaf, lo, hi }
}

const cellOf = (v, o, leaf) => Math.floor((v - o) / leaf)

// Cut points along one axis that split `cells` (sorted cell indices) into `k` parts of
// about equal count, as cell boundaries (a part is [cut[i], cut[i+1])). No part is narrower
// than `least` cells, so there may be fewer.
function quantileCuts(cells, k, least) {
  if (!cells.length) return [-Infinity, Infinity]
  const end = cells[cells.length - 1] + 1
  const parts = Math.max(1, Math.min(k, Math.floor((end - cells[0]) / least)))
  const cuts = []
  let from = cells[0]
  for (let i = 1; i < parts; i++) {
    const even = cells[Math.floor((i * cells.length) / parts)]
    from = Math.max(from + least, Math.min(even, end - (parts - i) * least))
    cuts.push(from)
  }
  return [-Infinity, ...cuts, Infinity]
}

/**
 * The tiles for `pos` (samples, relative coordinates) on `grid`, of the octree `load`
 * (meshMemory.js octreeLoad), or null when one solve fits, or when no tile does.
 * `bytesFor({ samples, nodes, entries })`: the bytes of a solve. Over `oneSolveBytes` it
 * tiles, each tile with its overlap planned to `heapTarget`. `overlapCells` is the least
 * overlap, and a tile without it at least `minCoreOverlaps` as wide: narrower ones would
 * solve little but overlaps, and leave a seam every few cells.
 * Returns { axes: [a, b], overlap, tiles: [{ core: { a0, a1, b0, b1 }, samples, bytes }] }.
 */
export function planMeshTiles(
  pos,
  grid,
  load,
  { bytesFor, oneSolveBytes, heapTarget, overlapCells = 8, minCoreOverlaps = 4 },
) {
  const n = pos.length / 3
  const whole = bytesFor(load)
  if (!(n > 0) || whole <= oneSolveBytes) return null
  const [a, b] = load.axes
  const ext = [0, 1, 2].map((k) => grid.hi[k] - grid.lo[k])
  const { origin, leaf } = grid
  const ca = new Int32Array(n),
    cb = new Int32Array(n)
  for (let i = 0; i < n; i++) {
    ca[i] = cellOf(pos[3 * i + a], origin[a], leaf)
    cb[i] = cellOf(pos[3 * i + b], origin[b], leaf)
  }
  const sortedA = Int32Array.from(ca).sort()
  const cellsA = sortedA[n - 1] - sortedA[0] + 1
  const minCore = minCoreOverlaps * overlapCells
  const first = Number.isFinite(whole) ? Math.max(2, Math.ceil(whole / heapTarget)) : 2
  for (let tiles = first; tiles <= 4096; tiles = Math.ceil(tiles * 1.5)) {
    const na = Math.max(1, Math.round(Math.sqrt((tiles * ext[a]) / Math.max(ext[b], 1e-12))))
    const nb = Math.max(1, Math.ceil(tiles / na))
    if (na > 1 && cellsA / na < minCore) return null
    const cutsA = quantileCuts(sortedA, na, minCore)
    // The overlap from each tile's own span (in cells), at least `overlapCells`.
    const ov = Math.max(overlapCells, Math.ceil(0.05 * (cellsA / na)))
    const out = []
    let fits = true
    for (let i = 0; i + 1 < cutsA.length && fits; i++) {
      const [a0, a1] = [cutsA[i], cutsA[i + 1]]
      const inStrip = []
      for (let s = 0; s < n; s++) if (ca[s] >= a0 && ca[s] < a1) inStrip.push(cb[s])
      const cutsB = quantileCuts(
        inStrip.sort((p, q) => p - q),
        nb,
        minCore,
      )
      for (let j = 0; j + 1 < cutsB.length && fits; j++) {
        const [b0, b1] = [cutsB[j], cutsB[j + 1]]
        let samples = 0
        for (let s = 0; s < n; s++)
          if (ca[s] >= a0 - ov && ca[s] < a1 + ov && cb[s] >= b0 - ov && cb[s] < b1 + ov) samples++
        if (!samples) continue
        // Its nodes reach two cells past its samples.
        const bytes = bytesFor({ samples, ...load.loadIn(a0 - ov - 2, a1 + ov + 2, b0 - ov - 2, b1 + ov + 2) })
        if (bytes > heapTarget) fits = false
        out.push({ core: { a0, a1, b0, b1 }, samples, bytes })
      }
    }
    if (fits) return { axes: [a, b], overlap: ov, tiles: out }
  }
  return null
}

// How many solves follow one another for a plan: its tiles, as many of them side by side as
// `workingBytes` holds beside `heldBytes`, each a solve of `solveBytes`. It follows from the
// memory alone, never from the number of workers.
export function solveTurns({ tiling, solveBytes, heldBytes }, workingBytes) {
  if (!tiling) return 1
  const beside = Math.max(1, Math.floor((workingBytes - heldBytes) / solveBytes))
  return Math.ceil(tiling.tiles.length / beside)
}

// The density trim's cell: crates/mesh TRIM_DENSITY_BACKOFF, two levels above the leaf.
export const TRIM_DENSITY_BACKOFF = 2

/**
 * The median support over all samples, as crates/mesh `SupportDensity::median_at` computes
 * it for one solve: each sample's weight splatted trilinearly onto a lattice of `cell`
 * (origin 0), the field evaluated trilinearly at every sample, the median taken. The
 * crate's density trim is relative to it; a tile alone would take its own samples'
 * median (quarry, 16 tiles: 790 to 2,099), so neighbours trimmed differently at a seam.
 * `weights` null = all 1; a weight that is not positive and finite splats nothing.
 */
export function supportMedian(pos, weights, cell) {
  const n = pos.length / 3
  if (!n) return 0
  const inv = 1 / cell
  let lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < n; i++)
    for (let k = 0; k < 3; k++) {
      const g = Math.floor(pos[3 * i + k] * inv)
      if (g < lo[k]) lo[k] = g
      if (g > hi[k]) hi[k] = g
    }
  lo = lo.map((v) => v - 1)
  const dim = [0, 1, 2].map((k) => hi[k] - lo[k] + 3)
  const key = (bx, by, bz) => ((bx - lo[0]) * dim[1] + (by - lo[1])) * dim[2] + (bz - lo[2])
  const slotOf = createCellIndex(2 * n)
  let sums = new Float64Array(Math.max(1024, 2 * n)),
    used = 0
  const corner = (f, d) => (d ? f : 1 - f)
  for (let i = 0; i < n; i++) {
    const w = weights ? (Number.isFinite(weights[i]) && weights[i] > 0 ? weights[i] : 0) : 1
    if (w <= 0) continue
    const g = [pos[3 * i] * inv, pos[3 * i + 1] * inv, pos[3 * i + 2] * inv]
    const b = g.map(Math.floor),
      f = [g[0] - b[0], g[1] - b[1], g[2] - b[2]]
    for (let c = 0; c < 8; c++) {
      const [dx, dy, dz] = [c & 1, (c >> 1) & 1, (c >> 2) & 1]
      const k = corner(f[0], dx) * corner(f[1], dy) * corner(f[2], dz)
      if (!(k > 0)) continue
      const kk = key(b[0] + dx, b[1] + dy, b[2] + dz)
      let slot = slotOf.get(kk, -1)
      if (slot < 0) {
        if (used === sums.length) {
          const grown = new Float64Array(2 * sums.length)
          grown.set(sums)
          sums = grown
        }
        slot = used++
        slotOf.set(kk, slot)
      }
      sums[slot] += w * k
    }
  }
  const at = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const g = [pos[3 * i] * inv, pos[3 * i + 1] * inv, pos[3 * i + 2] * inv]
    const b = g.map(Math.floor),
      f = [g[0] - b[0], g[1] - b[1], g[2] - b[2]]
    let v = 0
    for (let c = 0; c < 8; c++) {
      const [dx, dy, dz] = [c & 1, (c >> 1) & 1, (c >> 2) & 1]
      const slot = slotOf.get(key(b[0] + dx, b[1] + dy, b[2] + dz), -1)
      if (slot >= 0) v += sums[slot] * corner(f[0], dx) * corner(f[1], dy) * corner(f[2], dz)
    }
    at[i] = v
  }
  // The crate's select_nth at len/2: the upper median.
  return at.sort()[n >> 1]
}

// The samples of `tile` with its overlap, as the solver takes them.
export function tileInput(sub, plan, tile, grid) {
  const [a, b] = plan.axes,
    ov = plan.overlap
  const { a0, a1, b0, b1 } = tile.core
  const { origin, leaf } = grid
  const keep = []
  for (let i = 0; i < sub.pos.length / 3; i++) {
    const ia = cellOf(sub.pos[3 * i + a], origin[a], leaf),
      ib = cellOf(sub.pos[3 * i + b], origin[b], leaf)
    if (ia >= a0 - ov && ia < a1 + ov && ib >= b0 - ov && ib < b1 + ov) keep.push(i)
  }
  return samplesAt(sub, keep)
}

// The samples of `sub` at the places `keep`, as the solver takes them.
function samplesAt(sub, keep) {
  const pos = new Float32Array(keep.length * 3),
    nrm = new Float32Array(keep.length * 3),
    wgt = new Float32Array(keep.length)
  keep.forEach((s, j) => {
    for (let k = 0; k < 3; k++) {
      pos[3 * j + k] = sub.pos[3 * s + k]
      nrm[3 * j + k] = sub.nrm[3 * s + k]
    }
    wgt[j] = sub.wgt ? sub.wgt[s] : 1
  })
  return { pos, nrm, wgt }
}

// The leaf cells on each side of a border between tiles over which their implicit
// functions pass from one to the other.
export const SEAM_BLEND = 8
// Of those, a tile gives the values of the ones this near its own surface: as far as the
// other tile's can be from it, and the blend between them.
const SEAM_REACH = 2
// The corners of a cell, in the order of the marching cubes tables (crates/mesh).
const CORNERS = [
  [0, 0, 0],
  [1, 0, 0],
  [1, 1, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 0, 1],
  [1, 1, 1],
  [0, 1, 1],
]

/** What the solver is told of a tile's borders (crates/mesh `Seam`). */
export const seamArgs = (plan, { core: { a0, a1, b0, b1 } }, grid) => [
  ...grid.origin,
  ...plan.axes,
  a0,
  a1,
  b0,
  b1,
  SEAM_BLEND,
  SEAM_REACH,
]

// A cell, a corner or an edge of the leaf lattice as one number. The solve reaches a
// little past the samples' box, on either side.
const LATTICE_OFF = 2 ** 10,
  LATTICE_DIM = 2 ** 15
const latticeKey = (x, y, z) => ((x + LATTICE_OFF) * LATTICE_DIM + y + LATTICE_OFF) * LATTICE_DIM + z + LATTICE_OFF

// How many leaves a lattice point lies inside a tile's core along its axes (negative:
// outside), `ca`, `cb` its lattice coordinates there.
const depthIn = ({ a0, a1, b0, b1 }, ca, cb) => Math.min(ca - a0, a1 - ca, cb - b0, b1 - cb)

// The first of `n` items in ascending order of `value(i)` that is not below `least`.
function firstFrom(n, value, least) {
  let lo = 0,
    hi = n
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (value(mid) < least) lo = mid + 1
    else hi = mid
  }
  return lo
}

// The samples that the trim of the bands reads, those within the tiles' overlap of one,
// which is as far as the trim of a tile looks beside its core, as (from, to) => those as
// far about the cells [from, to) along x: a slab of the join takes its own.
export function bandSamples(sub, plan, grid) {
  const [a, b] = plan.axes
  const { origin, leaf } = grid
  const reach = SEAM_BLEND + plan.overlap
  const x = (i) => cellOf(sub.pos[3 * i], origin[0], leaf)
  const beside = []
  for (let i = 0; i < sub.pos.length / 3; i++) {
    const ca = cellOf(sub.pos[3 * i + a], origin[a], leaf) + 0.5,
      cb = cellOf(sub.pos[3 * i + b], origin[b], leaf) + 0.5
    if (plan.tiles.some((t) => Math.abs(depthIn(t.core, ca, cb)) <= reach)) beside.push(i)
  }
  beside.sort((p, q) => x(p) - x(q) || p - q)
  const all = samplesAt(sub, beside)
  const column = (j) => x(beside[j])
  return (from, to) => {
    const lo = firstFrom(beside.length, column, from - plan.overlap),
      hi = firstFrom(beside.length, column, to + plan.overlap)
    return {
      pos: all.pos.subarray(3 * lo, 3 * hi),
      nrm: all.nrm.subarray(3 * lo, 3 * hi),
      wgt: all.wgt.subarray(lo, hi),
    }
  }
}

// The samples (`pos`, three each) in the bands between the tiles of `plan`: by these what
// the join holds is planned (meshMemory.js finishBytes).
export function bandCount(pos, plan, grid) {
  const [a, b] = plan.axes
  let n = 0
  for (let i = 0; i < pos.length; i += 3) {
    const ca = cellOf(pos[i + a], grid.origin[a], grid.leaf) + 0.5,
      cb = cellOf(pos[i + b], grid.origin[b], grid.leaf) + 0.5
    if (!plan.tiles.some((t) => depthIn(t.core, ca, cb) >= SEAM_BLEND)) n++
  }
  return n
}

// The most cells of the tiles' bands that the join takes at once: what it holds of them,
// of their corners and of the samples about them, is that of one slab.
export const SLAB_CELLS = 1 << 18

// The slabs of x the join takes one after another, as [from, to) of cells: each of the
// next columns until they have `most` of the cells the tiles gave.
function slabsOf(seams, most) {
  const columns = new Map()
  for (const { cells } of seams)
    for (let i = 0; i < cells.length; i += 3) columns.set(cells[i], (columns.get(cells[i]) ?? 0) + 1)
  const slabs = []
  let held = Infinity
  for (const x of [...columns.keys()].sort((p, q) => p - q)) {
    if (held >= most) {
      slabs.push([x, x + 1])
      held = 0
    }
    slabs.at(-1)[1] = x + 1
    held += columns.get(x)
  }
  return slabs
}

// The cells of the slab [from, to) that the surface of the bands crosses, each once, with
// one value at each corner: those of the tiles that have it, each weighted by how far
// inside its core the corner lies, from nothing SEAM_BLEND leaves outside to all of it that
// far inside, and where every weight is nothing, that of the tile it lies deepest in. A
// corner at a face of the slab takes the values of the cells beside the slab too, so that
// both slabs give it the same. → { cells, values } as the march takes them.
function slabCells(seams, plan, from, to) {
  const [a, b] = plan.axes
  // The cells of each tile that have a corner of the slab, which the crate gives in the
  // order of x.
  const ranges = seams.map(({ cells }) => {
    const column = (i) => cells[3 * i]
    return [firstFrom(cells.length / 3, column, from - 1), firstFrom(cells.length / 3, column, to + 1)]
  })
  const total = ranges.reduce((s, [lo, hi]) => s + hi - lo, 0)
  const cellAt = createCellIndex(total)
  const cells = new Int32Array(3 * total)
  const cornerAt = createCellIndex(2 * total)
  const ofCell = new Int32Array(8 * total)
  let room = total + 8,
    sum = new Float64Array(room),
    weight = new Float64Array(room),
    deepest = new Float64Array(room),
    fallback = new Float64Array(room),
    last = new Int32Array(room),
    nCells = 0,
    nCorners = 0
  const grown = (array) => {
    const out = new array.constructor(2 * array.length)
    out.set(array)
    return out
  }
  const cell = [0, 0, 0],
    at = [0, 0, 0]
  seams.forEach((seam, tile) => {
    const { core } = plan.tiles[tile]
    for (let i = ranges[tile][0]; i < ranges[tile][1]; i++) {
      for (let k = 0; k < 3; k++) cell[k] = seam.cells[3 * i + k]
      // A cell of the slab, and not one beside it that only lends its corners.
      let c = -1
      if (cell[0] >= from && cell[0] < to) {
        const key = latticeKey(cell[0], cell[1], cell[2])
        c = cellAt.get(key, -1)
        if (c < 0) {
          c = nCells++
          cellAt.set(key, c)
          cells.set(cell, 3 * c)
        }
      }
      for (let j = 0; j < 8; j++) {
        for (let k = 0; k < 3; k++) at[k] = cell[k] + CORNERS[j][k]
        if (at[0] < from || at[0] > to) continue
        const value = seam.values[8 * i + j]
        const cornerKey = latticeKey(at[0], at[1], at[2])
        let v = cornerAt.get(cornerKey, -1)
        if (v < 0) {
          if (nCorners === room) {
            ;[sum, weight, deepest, fallback, last] = [sum, weight, deepest, fallback, last].map(grown)
            room *= 2
          }
          v = nCorners++
          cornerAt.set(cornerKey, v)
          deepest[v] = -Infinity
          last[v] = -1
        }
        if (c >= 0) ofCell[8 * c + j] = v
        // A tile has one value at a corner, however many of its cells hold it.
        if (last[v] === tile) continue
        last[v] = tile
        const depth = depthIn(core, at[a], at[b])
        const w = Math.max(0, Math.min(1, 0.5 + depth / (2 * SEAM_BLEND)))
        sum[v] += w * value
        weight[v] += w
        if (depth > deepest[v]) {
          deepest[v] = depth
          fallback[v] = value
        }
      }
    }
  })
  const values = new Float64Array(8 * nCells)
  let n = 0
  for (let c = 0; c < nCells; c++) {
    let below = 0
    for (let j = 0; j < 8; j++) {
      const v = ofCell[8 * c + j]
      const value = weight[v] > 0 ? sum[v] / weight[v] : fallback[v]
      values[8 * n + j] = value
      if (value < 0) below++
    }
    // The march makes nothing of the others.
    if (below === 0 || below === 8) continue
    cells.copyWithin(3 * n, 3 * c, 3 * c + 3)
    n++
  }
  return { cells: cells.slice(0, 3 * n), values: values.slice(0, 8 * n) }
}

/**
 * The surface in the bands between the tiles, from what each gave of them (`seams`, in
 * tile order: { cells (three indices each, in the order of x), values (eight each, at the
 * cells' corners) }), a slab of x at a time. `march({ cells, values, grid, from, to })`
 * makes the surface of the cells of one (slabCells). → what it made, slab by slab.
 */
export function joinSeams(seams, plan, grid, march) {
  return slabsOf(seams, SLAB_CELLS).map(([from, to]) =>
    march({ ...slabCells(seams, plan, from, to), grid: [...grid.origin, grid.leaf], from, to }),
  )
}

/**
 * Join the tiles' meshes and that of the bands between them (`parts`: [{ pos, idx, edges
 * (the lattice edge of each vertex, four i32: its lower corner and axis), mark (a byte a
 * triangle, 0 for surface: crates/mesh `fill_holes`) }], relative coordinates) into one:
 * the vertices of one lattice edge become one, at the mean of their positions.
 * → { pos, idx, mark }
 */
export function stitchTiles(parts) {
  const total = parts.reduce((s, p) => s + p.pos.length / 3, 0)
  const sum = new Float64Array(total * 3),
    cnt = new Uint32Array(total)
  const onEdge = createCellIndex(total)
  const nT = parts.reduce((s, p) => s + p.idx.length / 3, 0)
  const idx = new Uint32Array(3 * nT),
    mark = new Uint8Array(nT)
  let nv = 0,
    t = 0
  for (const part of parts) {
    const { pos, edges } = part
    const local = new Int32Array(pos.length / 3)
    for (let v = 0; v < local.length; v++) {
      const key = 3 * latticeKey(edges[4 * v], edges[4 * v + 1], edges[4 * v + 2]) + edges[4 * v + 3]
      let g = onEdge.get(key, -1)
      if (g < 0) {
        g = nv++
        onEdge.set(key, g)
      }
      for (let k = 0; k < 3; k++) sum[3 * g + k] += pos[3 * v + k]
      cnt[g]++
      local[v] = g
    }
    mark.set(part.mark, t / 3)
    for (const v of part.idx) idx[t++] = local[v]
  }
  const pos = new Float32Array(nv * 3)
  for (let g = 0; g < nv; g++) for (let k = 0; k < 3; k++) pos[3 * g + k] = sum[3 * g + k] / cnt[g]
  return { pos, idx, mark }
}

// The triangles of `idx` that `held` marks, over the vertices they use.
export function someTriangles(pos, idx, held) {
  const remap = new Int32Array(pos.length / 3).fill(-1)
  let nv = 0,
    n = 0
  for (let t = 0; t < idx.length; t += 3) {
    if (!held[t / 3]) continue
    n++
    for (let e = 0; e < 3; e++) if (remap[idx[t + e]] < 0) remap[idx[t + e]] = nv++
  }
  const outIdx = new Uint32Array(3 * n),
    outPos = new Float32Array(3 * nv)
  let o = 0
  for (let t = 0; t < idx.length; t += 3) if (held[t / 3]) for (let e = 0; e < 3; e++) outIdx[o++] = remap[idx[t + e]]
  for (let v = 0; v < remap.length; v++)
    if (remap[v] >= 0) for (let k = 0; k < 3; k++) outPos[3 * remap[v] + k] = pos[3 * v + k]
  return { pos: outPos, idx: outIdx }
}

/** Drop the connected pieces that explain less than `minShare` of the best-supported
 *  piece's support: the floater removal, run on the stitched mesh (a piece a tile border
 *  cut is no floater). As crates/mesh `drop_small_components`, a piece's support is the
 *  summed weight of the samples (`samples`, `weights`; relative coordinates) whose nearest
 *  vertex within `reach` lies on it — evidence, not area: Poisson inflates a 20-point
 *  speck into a ball a few cells across. Returns { pos, idx, pieces, dropped, droppedTris }. */
export function dropSmallPieces(pos, idx, minShare, { samples, weights = null, reach }) {
  const nv = pos.length / 3
  const parent = new Int32Array(nv).map((_, i) => i)
  const find = (x) => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]]
    return x
  }
  for (let t = 0; t < idx.length; t += 3) {
    const r = find(idx[t])
    parent[find(idx[t + 1])] = r
    parent[find(idx[t + 2])] = r
  }
  // Vertices hashed on a `reach` grid (a typed index: a Map stops at 2^24 entries, fewer
  // than a large mesh has vertices); each sample credits the piece of its nearest vertex.
  const inv = 1 / reach
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  for (const arr of [pos, samples])
    for (let i = 0; i < arr.length; i += 3)
      for (let k = 0; k < 3; k++) {
        if (arr[i + k] < lo[k]) lo[k] = arr[i + k]
        if (arr[i + k] > hi[k]) hi[k] = arr[i + k]
      }
  const dim = [0, 1, 2].map((k) => Math.floor((hi[k] - lo[k]) * inv) + 1)
  const cellKey = (cx, cy, cz) =>
    cx < 0 || cy < 0 || cz < 0 || cx >= dim[0] || cy >= dim[1] || cz >= dim[2] ? -1 : (cx * dim[1] + cy) * dim[2] + cz
  const at = (x, k) => Math.floor((x - lo[k]) * inv)
  const head = createCellIndex(nv)
  const next = new Int32Array(nv)
  for (let v = 0; v < nv; v++) {
    const key = cellKey(at(pos[3 * v], 0), at(pos[3 * v + 1], 1), at(pos[3 * v + 2], 2))
    next[v] = head.get(key, -1)
    head.set(key, v)
  }
  const support = new Map()
  const r2 = reach * reach
  for (let s = 0; s < samples.length / 3; s++) {
    const [x, y, z] = [samples[3 * s], samples[3 * s + 1], samples[3 * s + 2]]
    const [cx, cy, cz] = [at(x, 0), at(y, 1), at(z, 2)]
    let best = -1,
      bestD = r2
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const key = cellKey(cx + dx, cy + dy, cz + dz)
          for (let v = key < 0 ? -1 : head.get(key, -1); v >= 0; v = next[v]) {
            const d = (pos[3 * v] - x) ** 2 + (pos[3 * v + 1] - y) ** 2 + (pos[3 * v + 2] - z) ** 2
            if (d <= bestD) {
              bestD = d
              best = v
            }
          }
        }
    if (best >= 0) {
      const r = find(best)
      support.set(r, (support.get(r) ?? 0) + (weights ? weights[s] : 1))
    }
  }
  const roots = new Set()
  for (let t = 0; t < idx.length; t += 3) roots.add(find(idx[t]))
  const most = maxOf(support.values(), 0)
  const keepRoot = (r) => (support.get(r) ?? 0) >= minShare * most
  const remap = new Int32Array(nv).fill(-1)
  const outIdx = []
  let n = 0,
    droppedTris = 0
  for (let t = 0; t < idx.length; t += 3) {
    if (!keepRoot(find(idx[t]))) {
      droppedTris++
      continue
    }
    for (let e = 0; e < 3; e++) {
      const v = idx[t + e]
      if (remap[v] < 0) remap[v] = n++
      outIdx.push(remap[v])
    }
  }
  const outPos = new Float32Array(n * 3)
  for (let v = 0; v < nv; v++) if (remap[v] >= 0) for (let k = 0; k < 3; k++) outPos[3 * remap[v] + k] = pos[3 * v + k]
  let dropped = 0
  for (const r of roots) if (!keepRoot(r)) dropped++
  return { pos: outPos, idx: Uint32Array.from(outIdx), pieces: roots.size, dropped, droppedTris }
}
