// The octree of a screened Poisson solve, counted before it starts, and the build of the
// solver that holds it (what it needs: meshHeap.js). Pure.
//
// The solver (crates/mesh) keeps its octree per node and, at the finest level, a matrix
// row of up to 125 neighbours per node, so its heap follows the nodes and the matrix
// entries, not the samples: a flat field and a wood of the same sample count differ by
// half. Both are counted exactly from the samples' cells (octreeLoad), which takes a
// fraction of a second where a solve takes a minute.

import { createCellIndex } from './cellIndex.js'
import { poissonHeapBytes } from './meshHeap.js'

const pow2 = (n) => 2 ** Math.ceil(Math.log2(n))
const popcount = (v) => {
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

// A node's matrix row reaches this many cells around it (crates/mesh PoissonLayer::solve).
const REACH = 2
// The table of nodes per column is binned to at most this many bins a side.
const MAX_BINS = 2048

/**
 * The octree the solver builds for the samples `pos` on `grid` ({ origin, leaf }:
 * meshTiles.js poissonGrid) at `depth`: every level, with
 *  - nodes, and the `entries` of its matrix;
 *  - places: the cells within two of a node, which hold the solution of the levels above;
 *  - ids: the places in the lists of the samples in a cell that outgrow their first four;
 *  - crowd: at most this many samples lie in the 27 cells around one (or all do).
 * → { samples, nodes, entries (those of the finest level), levels (finest first),
 * axes: [a, b], loadIn(a0, a1, b0, b1) }: `axes` the two longest; `loadIn` the { nodes,
 * entries, levels } of the octree over the columns of the finest cells [a0, a1) × [b0, b1)
 * (never fewer than there are; ±Infinity: to the end).
 */
export function octreeLoad(pos, grid, depth) {
  const n = pos.length / 3
  if (!(n > 0)) {
    const none = { nodes: 0, entries: 0, levels: [] }
    return { samples: 0, ...none, axes: [0, 1], loadIn: () => none }
  }
  // Of a sample at a level: its own cell, and the nodes around it. Those are the cells from
  // `at` over SPAN along each axis, and one more where `wide` has the axis's bit: at the
  // finest level two each way (PoissonLayer::from_points), and above each level the cells
  // whose basis reaches one of its nodes (::from_next_layer).
  let own = alike({ at: new Int32Array(3 * n).map((_, i) => cellOf(pos[i], i % 3, grid)) })
  let nodes = { at: own.at.map((c) => c - 2), wide: new Uint8Array(own.count.length) }
  let span = 4
  const levels = []
  for (let l = 0; l <= depth; l++) {
    levels.push(levelLoad(own, nodes, span, levels[0]?.axes))
    if (l === depth) break
    own = alike({ at: own.at.map((c) => c >> 1), count: own.count })
    nodes = alike(coarser(nodes, span))
    span = SPAN
  }
  const of = (all) => ({ nodes: all[0].nodes, entries: all[0].entries, levels: all })
  return {
    samples: n,
    ...of(levels.map(({ axes, loadIn, ...load }) => load)),
    axes: levels[0].axes,
    loadIn: (a0, a1, b0, b1) => {
      let [from, to] = [
        [a0, b0],
        [a1, b1],
      ]
      return of(
        levels.map((level) => {
          const load = level.loadIn(from[0], to[0], from[1], to[1])
          from = from.map((c) => Math.floor((c + 1) / 2) - 2)
          to = to.map((c) => Math.floor(c / 2) + 2)
          return load
        }),
      )
    },
  }
}

const cellOf = (v, k, { origin, leaf }) => Math.floor((v - origin[k]) / leaf)
const SPAN = 5

/** The nodes above those of `nodes` ({ at, wide }, over `span`). */
function coarser({ at, wide }, span) {
  const up = { at: new Int32Array(at.length), wide: new Uint8Array(wide.length) }
  for (let i = 0; i < at.length; i++) {
    const s = Math.floor(i / 3)
    const last = at[i] + span + ((wide[s] >> (i % 3)) & 1)
    up.at[i] = ((at[i] + 1) >> 1) - 2
    if (((last + 1) >> 1) + 1 - up.at[i] > SPAN) up.wide[s] |= 1 << (i % 3)
  }
  return up
}

/** The cells `at` (three numbers each) that differ, with their `wide` where given and how
 *  many there are of each (`count`: of those given). */
function alike({ at, wide = null, count = null }) {
  const n = at.length / 3
  const [lo, hi] = boundsOf(at)
  const size = lo.map((v, k) => hi[k] - v + 1)
  const slotOf = createCellIndex(1024)
  const kept = new Int32Array(n), // the first of each
    counts = new Int32Array(n)
  let m = 0
  for (let i = 0; i < n; i++) {
    const [x, y, z] = [at[3 * i] - lo[0], at[3 * i + 1] - lo[1], at[3 * i + 2] - lo[2]]
    const key = ((x * size[1] + y) * size[2] + z) * 8 + (wide?.[i] ?? 0)
    let slot = slotOf.get(key, -1)
    if (slot < 0) {
      slot = m++
      slotOf.set(key, slot)
      kept[slot] = i
    }
    counts[slot] += count?.[i] ?? 1
  }
  return {
    at: new Int32Array(3 * m).map((_, i) => at[3 * kept[Math.floor(i / 3)] + (i % 3)]),
    wide: wide && new Uint8Array(m).map((_, s) => wide[kept[s]]),
    count: counts.slice(0, m),
  }
}

function boundsOf(at) {
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < at.length; i++) {
    const k = i % 3
    if (at[i] < lo[k]) lo[k] = at[i]
    if (at[i] > hi[k]) hi[k] = at[i]
  }
  return [lo, hi]
}

/**
 * One level of octreeLoad, with its columns along `asked` (its two longest axes without).
 *
 * The cells are bits along the shortest axis, a slice of the longest at a time: a slice of
 * nodes is the first cells of the slices up to it, spread along the others.
 */
function levelLoad(own, { at, wide }, span, asked) {
  const [lo, hi] = boundsOf(at)
  for (let k = 0; k < 3; k++) hi[k] += 1 // the wide ones
  const [a, b] = asked ?? [0, 1, 2].sort((p, q) => hi[q] - lo[q] - (hi[p] - lo[p]))
  const c = 3 - a - b

  // Sizes with room for the spread and the rows' reach, so no shift leaves its row.
  const firstA = hi[a] - lo[a] + 1
  const nA = firstA + span // slices that hold nodes
  const nB = hi[b] - lo[b] + 1 + span + 2 * REACH // and the rows of the places around them
  const words = (hi[c] - lo[c] + 1 + span + 2 * REACH + 31) >>> 5
  const slice = () => new Uint32Array(nB * words)

  // The first cells by slice (a counting sort). A wide axis has two of them, side by side.
  const each = (visit) => {
    for (let s = 0; s < wide.length; s++)
      for (let more = 0; more < 8; more++) if ((more & wide[s]) === more) visit(s, more)
  }
  const along = (s, more, k) => at[3 * s + k] + ((more >> k) & 1) - lo[k]
  const first = new Int32Array(nA + 1)
  each((s, more) => first[along(s, more, a) + 1]++)
  for (let s = 0; s < nA; s++) first[s + 1] += first[s]
  const order = new Float64Array(first[nA]),
    fill = first.slice()
  each((s, more) => (order[fill[along(s, more, a)]++] = 8 * s + more))

  // The first cells of slice `s`, from `before` on spread over `reach` along b and c.
  const raw = slice(),
    row = slice()
  const spread = (s, out, before, reach) => {
    raw.fill(0)
    row.fill(0)
    out.fill(0)
    for (let o = first[s]; o < first[s + 1]; o++) {
      const more = order[o] % 8
      const i = (order[o] - more) / 8
      const z = along(i, more, c) + REACH - before
      raw[(along(i, more, b) + REACH - before) * words + (z >>> 5)] |= 1 << (z & 31)
    }
    for (let j = 0; j < raw.length; j++) {
      const v = raw[j]
      if (!v) continue
      row[j] |= v
      for (let r = 1; r <= reach; r++) {
        row[j] |= v << r
        row[j + 1] |= v >>> (32 - r)
      }
    }
    for (let j = 0; j < row.length; j++) {
      const v = row[j]
      if (v) for (let r = 0; r <= reach; r++) out[j + r * words] |= v
    }
  }

  // Half of the cells around a node (each pair counts twice), by lines along the shortest
  // axis, without the node's own line: the slice they reach back to, the words.
  const lines = []
  for (let da = 0; da <= REACH; da++)
    for (let db = -REACH; db <= REACH; db++) if (da > 0 || db > 0) lines.push([da, db * words])

  // From two before the first node on, along both.
  const bin = Math.ceil(Math.max(nA + 2 * REACH, nB) / MAX_BINS)
  const [binsA, binsB] = [Math.ceil((nA + 2 * REACH) / bin), Math.ceil(nB / bin)]
  // Then summed over both axes. A pair counts where its later node lies.
  const nodeTable = new Float64Array((binsA + 1) * (binsB + 1))
  const pairTable = new Float64Array(nodeTable.length)
  const idTable = new Float64Array(nodeTable.length)
  const placeTable = new Float64Array(nodeTable.length)
  const tableAt = (s, r) => (Math.floor(s / bin) + 1) * (binsB + 1) + 1 + Math.floor(r / bin)
  let most = 0,
    samples = 0
  own.count.forEach((count, i) => {
    samples += count
    most = Math.max(most, count)
    // With the mark of the node itself.
    if (count >= 4)
      idTable[tableAt(own.at[3 * i + a] - lo[a] + REACH, own.at[3 * i + b] - lo[b] + REACH)] += pow2(count + 1)
  })
  const crowd = Math.min(samples, 27 * most)
  // Every slice of the cells from `before` the first ones over `reach`, into one of `slices`.
  const eachSlice = (before, reach, slices, visit) => {
    const spreads = Array.from({ length: reach + 1 }, slice)
    for (let s = 0; s < firstA + reach; s++) {
      const next = spreads[s % spreads.length]
      if (s < firstA) spread(s, next, before, reach)
      else next.fill(0)
      const now = slices[s % slices.length]
      now.fill(0)
      for (const from of spreads) for (let j = 0; j < now.length; j++) now[j] |= from[j]
      visit(s, now)
    }
  }
  eachSlice(REACH, span + 2 * REACH, [slice()], (s, now) => {
    for (let j = 0; j < now.length; j++) if (now[j]) placeTable[tableAt(s, Math.floor(j / words))] += popcount(now[j])
  })
  const slices = Array.from({ length: REACH + 1 }, slice)
  eachSlice(0, span, slices, (s, now) => {
    for (let j = 0; j < now.length; j++) {
      const v = now[j]
      if (!v) continue
      const here = popcount(v)
      const column = tableAt(s + REACH, Math.floor(j / words))
      nodeTable[column] += here
      let links = 0
      for (let r = 1; r <= REACH; r++) links += popcount(v & ((v >>> r) | (now[j + 1] << (32 - r))))
      for (const [da, db] of lines) {
        if (da > s) break
        const other = slices[(s - da) % slices.length]
        const [before, at, after] = [other[j + db - 1], other[j + db], other[j + db + 1]]
        if (!(before | at | after)) continue
        links += popcount(v & at)
        for (let r = 1; r <= REACH; r++)
          links += popcount(v & ((at >>> r) | (after << (32 - r)))) + popcount(v & ((at << r) | (before >>> (32 - r))))
      }
      pairTable[column] += links
    }
  })
  for (const table of [nodeTable, pairTable, idTable, placeTable])
    for (let i = 1; i <= binsA; i++)
      for (let j = 1; j <= binsB; j++) {
        const at = i * (binsB + 1) + j
        table[at] += table[at - 1] + table[at - binsB - 1] - table[at - binsB - 2]
      }
  const edge = (cellAt, base, bins, round) => Math.max(0, Math.min(bins, round((cellAt - base + REACH) / bin)))
  const loadIn = (a0, a1, b0, b1) => {
    // Of a table over these columns and `more` around them.
    const sum = (table, more = 0) => {
      const [i0, i1] = [edge(a0 - more, lo[a], binsA, Math.floor), edge(a1 + more, lo[a], binsA, Math.ceil)]
      const [j0, j1] = [edge(b0 - more, lo[b], binsB, Math.floor), edge(b1 + more, lo[b], binsB, Math.ceil)]
      if (i1 <= i0 || j1 <= j0) return 0
      const at = (i, j) => table[i * (binsB + 1) + j]
      return at(i1, j1) - at(i0, j1) - at(i1, j0) + at(i0, j0)
    }
    const inside = sum(nodeTable)
    return {
      nodes: inside,
      entries: inside + 2 * sum(pairTable),
      places: sum(placeTable, REACH),
      ids: sum(idTable),
      crowd,
    }
  }
  return { ...loadIn(-Infinity, Infinity, -Infinity, Infinity), axes: [a, b], loadIn }
}

const GiB = 2 ** 30
// The 32-bit build: 4 GiB, a little left for the module itself; and no array of 2 GiB or
// more, which the matrix values reach at 2^28 entries.
export const HEAP32_BYTES = 4 * GiB - 64 * 2 ** 20
const MAX_ENTRIES32 = 2 ** 28 - 1
/** The most a heap of the 64-bit build can grow to, whatever the solve. */
export const MOST64_BYTES = 16 * GiB
/** What a solve is planned with in it. */
export const HEAP64_BYTES = MOST64_BYTES - 64 * 2 ** 20

/** The build that solves `load`: the 32-bit one, which is faster, where the solve is sure
 *  to fit it, else the 64-bit one where there is one (`memory64`). `trims`: { open }
 *  (meshHeap.js).
 *  → { bits, bytes }, bytes Infinity when neither holds it. */
export function solverFor(load, memory64, trims) {
  const bytes = poissonHeapBytes(load, 32, trims)
  if (load.entries <= MAX_ENTRIES32 && bytes <= HEAP32_BYTES) return { bits: 32, bytes }
  return { bits: 64, bytes: memory64 ? poissonHeapBytes(load, 64, trims) : Infinity }
}

// What the join of the tiles, the simplification and the colouring of the mesh take, by the
// triangle: of the solved surface (its tiles' parts, their join and the simplification's
// structures) and of the mesh made (its arrays and colours). Measured
// on blocks of 77 to 250 photos at 2.7 to 3.1 M solved triangles: 740 to 760 MiB for a mesh
// of 1 M, 1.36 to 1.43 GiB for one of 2.5 to 2.9 M; and on 9 M solved triangles kept
// unsimplified: 5.4 GiB.
const FINISH_SOLVED_BYTES = 180
const FINISH_MESH_BYTES = 480
// What the join of a solve in tiles holds beside that, by the sample in the bands between
// them: the cells the tiles give of the bands, 44 bytes each (core/products/meshTiles.js).
// Measured on four surveys of 460 k to 1.5 M samples in 4 to 16 tiles: 14 to 25 cells a
// sample, and a finish that peaks 80 to 330 MB above that of the tiles' surfaces alone.
const FINISH_BAND_BYTES = 1100

/** The memory of the join, the simplification and the colouring of a mesh whose solve makes
 *  `solved` triangles and that is simplified to at most `target` (0: not simplified).
 *  `banded`: the samples in the bands between its tiles (0: one solve). */
export function finishBytes(solved, target, banded = 0) {
  const made = target > 0 ? Math.min(target, solved) : solved
  return Math.ceil(FINISH_SOLVED_BYTES * solved + FINISH_MESH_BYTES * made + FINISH_BAND_BYTES * banded)
}
