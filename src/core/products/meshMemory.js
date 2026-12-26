// The octree of a screened Poisson solve, counted before it starts, and the build of the
// solver that holds it (what it needs: meshHeap.js). Pure.
//
// The solver (crates/mesh) keeps its octree per node and, at the finest level, a matrix
// row of up to 125 neighbours per node, so its heap follows the nodes and the matrix
// entries, not the samples: a flat field and a wood of the same sample count differ by
// half. Both are counted exactly from the samples' cells (octreeLoad), which takes a
// fraction of a second where a solve takes a minute.

import { poissonHeapBytes } from './meshHeap.js'

const popcount = (v) => {
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

// The nodes of a level around the samples: `cell` of a sample's cell in the finest grid, and
// how far around it they reach (crates/mesh PoissonLayer::from_points and ::from_next_layer).
const FINEST = { cell: (c) => c, back: 2, ahead: 2 }
const COARSER = { cell: (c) => (c + 1) >> 1, back: 3, ahead: 2 }
// A node's matrix row reaches this many cells around it (PoissonLayer::solve).
const REACH = 2
// The table of nodes per column is binned to at most this many bins a side.
const MAX_BINS = 2048

/**
 * The two finest octree levels the solver builds for the samples `pos` on `grid`
 * ({ origin, leaf }: meshTiles.js poissonGrid).
 * → { samples, nodes, entries, coarser: { nodes, entries }, axes: [a, b],
 * loadIn(a0, a1, b0, b1) }: `entries` of a level's matrix; `coarser` the level above the
 * finest; `axes` the two longest; `loadIn` the { nodes, entries, coarser } of the octree
 * over the columns of the finest cells [a0, a1) × [b0, b1) (never fewer than there are;
 * ±Infinity: to the end).
 */
export function octreeLoad(pos, grid) {
  const n = pos.length / 3
  const finest = levelLoad(pos, grid, FINEST)
  const { axes, nodes, entries } = finest
  const coarser = levelLoad(pos, grid, COARSER, axes)
  // The coarser nodes over the finest ones from `from`, and up to `to`.
  const from = (cell) => Math.floor((cell + 1) / 2) - 2
  const to = (cell) => Math.floor(cell / 2) + 2
  return {
    samples: n,
    nodes,
    entries,
    coarser: { nodes: coarser.nodes, entries: coarser.entries },
    axes,
    loadIn: (a0, a1, b0, b1) => ({
      ...finest.loadIn(a0, a1, b0, b1),
      coarser: coarser.loadIn(from(a0), to(a1), from(b0), to(b1)),
    }),
  }
}

/**
 * One level of octreeLoad, with its columns along `asked` (null: its two longest axes).
 *
 * The cells are bits along the shortest axis, a slice of the longest at a time: a slice of
 * nodes is the samples' cells of the slices around it, spread along the others.
 */
function levelLoad(pos, grid, { cell: cellOf, back, ahead }, asked = null) {
  const PAD = back + REACH
  const n = pos.length / 3
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  const cell = (i, k) => cellOf(Math.floor((pos[3 * i + k] - grid.origin[k]) / grid.leaf))
  for (let i = 0; i < n; i++)
    for (let k = 0; k < 3; k++) {
      const c = cell(i, k)
      if (c < lo[k]) lo[k] = c
      if (c > hi[k]) hi[k] = c
    }
  const longest = [0, 1, 2].sort((p, q) => hi[q] - lo[q] - (hi[p] - lo[p]))
  const [a, b] = asked ?? longest
  const c = 3 - a - b
  const axes = [a, b]
  if (!(n > 0) || !Number.isFinite(hi[a] - lo[a]))
    return { nodes: 0, entries: 0, axes, loadIn: () => ({ nodes: 0, entries: 0 }) }

  // Sizes with room for the spread and the rows' reach, so no shift leaves its row.
  const nA = hi[a] - lo[a] + 1 + back + ahead // slices that hold nodes
  const nB = hi[b] - lo[b] + 1 + 2 * PAD
  const words = (hi[c] - lo[c] + 1 + 2 * PAD + 31) >>> 5
  const slice = () => new Uint32Array(nB * words)

  // The samples by slice (a counting sort).
  const first = new Int32Array(nA + 1)
  for (let i = 0; i < n; i++) first[cell(i, a) - lo[a] + 1]++
  for (let s = 0; s < nA; s++) first[s + 1] += first[s]
  const order = new Int32Array(n),
    fill = first.slice()
  for (let i = 0; i < n; i++) order[fill[cell(i, a) - lo[a]]++] = i

  // The cells of slice `s` of samples, spread along b and c.
  const raw = slice(),
    wide = slice()
  const spread = (s, out) => {
    raw.fill(0)
    wide.fill(0)
    out.fill(0)
    for (let o = first[s]; o < first[s + 1]; o++) {
      const i = order[o]
      const z = cell(i, c) - lo[c] + PAD
      raw[(cell(i, b) - lo[b] + PAD) * words + (z >>> 5)] |= 1 << (z & 31)
    }
    for (let j = 0; j < raw.length; j++) {
      const v = raw[j]
      if (!v) continue
      wide[j] |= v
      for (let r = 1; r <= ahead; r++) {
        wide[j] |= v << r
        wide[j + 1] |= v >>> (32 - r)
      }
      for (let r = 1; r <= back; r++) {
        wide[j] |= v >>> r
        wide[j - 1] |= v << (32 - r)
      }
    }
    for (let j = 0; j < wide.length; j++) {
      const v = wide[j]
      if (v) for (let r = -back; r <= ahead; r++) out[j + r * words] |= v
    }
  }

  // Half of a row's offsets (each pair counts twice): the slice they reach back to, the
  // words, the bits.
  const offsets = []
  for (let da = 0; da <= REACH; da++)
    for (let db = -REACH; db <= REACH; db++)
      for (let dc = -REACH; dc <= REACH; dc++)
        if (da > 0 || db > 0 || (db === 0 && dc > 0)) offsets.push([da, db * words, dc])

  const bin = Math.ceil(Math.max(nA, nB) / MAX_BINS)
  const [binsA, binsB] = [Math.ceil(nA / bin), Math.ceil(nB / bin)]
  // Then summed over both axes. A pair counts where its later node lies.
  const nodeTable = new Float64Array((binsA + 1) * (binsB + 1))
  const pairTable = new Float64Array(nodeTable.length)
  const spreads = Array.from({ length: back + ahead + 1 }, slice)
  const slices = Array.from({ length: REACH + 1 }, slice)
  const samplesA = hi[a] - lo[a] + 1
  let nodes = 0,
    pairs = 0
  // Node slice `s` lies `back` before the samples' slice `s`.
  for (let s = 0; s < nA; s++) {
    const next = spreads[s % spreads.length]
    if (s < samplesA) spread(s, next)
    else next.fill(0)
    const now = slices[s % slices.length]
    now.fill(0)
    for (const from of spreads) for (let j = 0; j < now.length; j++) now[j] |= from[j]
    const row = (Math.floor(s / bin) + 1) * (binsB + 1) + 1
    for (let j = 0; j < now.length; j++) {
      const v = now[j]
      if (!v) continue
      const here = popcount(v)
      nodes += here
      const at = row + Math.floor(Math.floor(j / words) / bin)
      nodeTable[at] += here
      let links = 0
      for (const [da, db, dc] of offsets) {
        if (da > s) break
        const other = slices[(s - da) % slices.length]
        const k = j + db
        const w =
          dc === 0
            ? other[k]
            : dc > 0
              ? (other[k] >>> dc) | (other[k + 1] << (32 - dc))
              : (other[k] << -dc) | (other[k - 1] >>> (32 + dc))
        if (w & v) links += popcount(w & v)
      }
      pairs += links
      pairTable[at] += links
    }
  }
  for (const table of [nodeTable, pairTable])
    for (let i = 1; i <= binsA; i++)
      for (let j = 1; j <= binsB; j++) {
        const at = i * (binsB + 1) + j
        table[at] += table[at - 1] + table[at - binsB - 1] - table[at - binsB - 2]
      }
  const edge = (cellAt, base, bins, round) => Math.max(0, Math.min(bins, round((cellAt - base) / bin)))
  const loadIn = (a0, a1, b0, b1) => {
    const [i0, i1] = [edge(a0, lo[a] - back, binsA, Math.floor), edge(a1, lo[a] - back, binsA, Math.ceil)]
    const [j0, j1] = [edge(b0, lo[b] - PAD, binsB, Math.floor), edge(b1, lo[b] - PAD, binsB, Math.ceil)]
    if (i1 <= i0 || j1 <= j0) return { nodes: 0, entries: 0 }
    const sum = (table) => {
      const at = (i, j) => table[i * (binsB + 1) + j]
      return at(i1, j1) - at(i0, j1) - at(i1, j0) + at(i0, j0)
    }
    const inside = sum(nodeTable)
    return { nodes: inside, entries: inside + 2 * sum(pairTable) }
  }
  return { nodes, entries: nodes + 2 * pairs, axes, loadIn }
}

const GiB = 2 ** 30
// The 32-bit build: 4 GiB, a little left for the module itself; and no array over 2 GiB,
// which the matrix values pass above 2^27 entries.
export const HEAP32_BYTES = 4 * GiB - 64 * 2 ** 20
const MAX_ENTRIES32 = 2 ** 27
/** The same of the 64-bit build, whose heap stops at 16 GiB. */
export const HEAP64_BYTES = 16 * GiB - 64 * 2 ** 20

/** The build that solves `load`: the 32-bit one, which is faster, where the solve is sure
 *  to fit it, else the 64-bit one where there is one (`memory64`).
 *  → { bits, bytes }, bytes Infinity when neither holds it. */
export function solverFor(load, memory64) {
  const bytes = poissonHeapBytes(load, 32)
  if (load.entries <= MAX_ENTRIES32 && bytes <= HEAP32_BYTES) return { bits: 32, bytes }
  return { bits: 64, bytes: memory64 ? poissonHeapBytes(load, 64) : Infinity }
}
