// The memory a screened Poisson solve needs, known before it starts. Pure.
//
// The solver (crates/mesh) keeps its octree per node and, at the finest level, a matrix
// row of up to 125 neighbours per node, so its heap follows the nodes and the matrix
// entries, not the samples: a flat field and a wood of the same sample count differ by
// half. Both are counted exactly from the samples' cells (octreeLoad), which takes a
// fraction of a second where a solve takes a minute.

const popcount = (v) => {
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

// A sample makes every cell within this many of its own a node, and a node's matrix row
// reaches as far (crates/mesh PoissonLayer::from_points and ::solve).
const REACH = 2
const PAD = 2 * REACH
// The table of nodes per column is binned to at most this many bins a side.
const MAX_BINS = 2048

/**
 * The finest octree level the solver builds for the samples `pos` on `grid`
 * ({ origin, leaf }: meshTiles.js poissonGrid).
 * → { samples, nodes, entries, axes: [a, b], loadIn(a0, a1, b0, b1) }: `entries` of its
 * matrix; `axes` the two longest; `loadIn` the { nodes, entries } of the octree over the
 * columns of cells [a0, a1) × [b0, b1) (never fewer than there are; ±Infinity: to the end).
 *
 * The cells are bits along the shortest axis, a slice of the longest at a time: a slice of
 * nodes is the samples' cells of the five slices around it, spread by two along the others.
 */
export function octreeLoad(pos, grid) {
  const n = pos.length / 3
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  const cell = (i, k) => Math.floor((pos[3 * i + k] - grid.origin[k]) / grid.leaf)
  for (let i = 0; i < n; i++)
    for (let k = 0; k < 3; k++) {
      const c = cell(i, k)
      if (c < lo[k]) lo[k] = c
      if (c > hi[k]) hi[k] = c
    }
  const [a, b, c] = [0, 1, 2].sort((p, q) => hi[q] - lo[q] - (hi[p] - lo[p]))
  const axes = [a, b]
  if (!(n > 0) || !Number.isFinite(hi[a] - lo[a]))
    return { samples: 0, nodes: 0, entries: 0, axes, loadIn: () => ({ nodes: 0, entries: 0 }) }

  // Sizes with room for the spread and the rows' reach, so no shift leaves its row.
  const nA = hi[a] - lo[a] + 1 + 2 * REACH // slices that hold nodes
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
      wide[j] |= v | (v << 1) | (v << 2) | (v >>> 1) | (v >>> 2)
      wide[j + 1] |= (v >>> 31) | (v >>> 30)
      wide[j - 1] |= (v << 31) | (v << 30)
    }
    for (let j = 0; j < wide.length; j++) {
      const v = wide[j]
      if (v) for (let r = -REACH; r <= REACH; r++) out[j + r * words] |= v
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
  const spreads = Array.from({ length: 2 * REACH + 1 }, slice)
  const slices = Array.from({ length: REACH + 1 }, slice)
  const samplesA = hi[a] - lo[a] + 1
  let nodes = 0,
    pairs = 0
  // Node slice `s` lies `REACH` before the samples' slice `s`.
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
    const [i0, i1] = [edge(a0, lo[a] - REACH, binsA, Math.floor), edge(a1, lo[a] - REACH, binsA, Math.ceil)]
    const [j0, j1] = [edge(b0, lo[b] - PAD, binsB, Math.floor), edge(b1, lo[b] - PAD, binsB, Math.ceil)]
    if (i1 <= i0 || j1 <= j0) return { nodes: 0, entries: 0 }
    const sum = (table) => {
      const at = (i, j) => table[i * (binsB + 1) + j]
      return at(i1, j1) - at(i0, j1) - at(i1, j0) + at(i0, j0)
    }
    const inside = sum(nodeTable)
    return { nodes: inside, entries: inside + 2 * sum(pairTable) }
  }
  return { samples: n, nodes, entries: nodes + 2 * pairs, axes, loadIn }
}

const GiB = 2 ** 30
// What the module itself and small arrays take.
const BASE_BYTES = 64 * 2 ** 20
// Per node of the finest level, with the coarser levels': the cell maps, the search tree
// and the vectors of the solve. Per matrix entry: a value and an index as wide as an
// address. The matrix is two arrays that grow by doubling, so what counts is the power of
// two above its entries, and a quarter of it again is left behind by the growth.
//
// Set to cover every peak measured: 37 solves of two aerial scenes and a close-range one,
// whole and in parts, from 70 thousand to 1.8 million nodes in both builds (Chrome 159),
// peaked at 0.66 to 0.99 of this. A solve planned too large costs little (the slower build,
// a tile more), one planned too small is lost.
const NODE_BYTES = { 32: 1900, 64: 2200 }
const ENTRY_BYTES = { 32: 12, 64: 16 }
const GROWTH = 1.25
// The 32-bit build: 4 GiB, a little left for what the figures above miss; and no array
// over 2 GiB, which the matrix values pass above 2^27 entries.
export const HEAP32_BYTES = 4 * GiB - 64 * 2 ** 20
const MAX_ENTRIES32 = 2 ** 27
/** The most one solve may plan for: the 64-bit build stops at 16 GiB, and near it the
 *  growth of an array can still fail. */
export const HEAP64_BYTES = 12 * GiB

/** The peak heap of a solve of `load` (octreeLoad) in the 32- or 64-bit build. */
export const poissonHeapBytes = ({ nodes, entries }, bits = 64) =>
  BASE_BYTES + NODE_BYTES[bits] * nodes + GROWTH * ENTRY_BYTES[bits] * 2 ** Math.ceil(Math.log2(Math.max(4, entries)))

/** The build that solves `load`: the 32-bit one, which is faster, where the solve is sure
 *  to fit it, else the 64-bit one where there is one (`memory64`).
 *  → { bits, bytes }, bytes Infinity when neither holds it. */
export function solverFor(load, memory64) {
  const bytes = poissonHeapBytes(load, 32)
  if (load.entries <= MAX_ENTRIES32 && bytes <= HEAP32_BYTES) return { bits: 32, bytes }
  return { bits: 64, bytes: memory64 ? poissonHeapBytes(load, 64) : Infinity }
}
