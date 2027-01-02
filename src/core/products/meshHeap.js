// The heap of a screened Poisson solve (crates/mesh), by a replay of what it allocates. Pure.
//
// A WebAssembly heap never shrinks, and it grows by each block that fits in no gap. Most of
// a solve's is the matrix of the finest level: two arrays, made at their size. Where they fall
// depends on where a few MB of other blocks lie, so two octrees with the same counts can
// differ. The replay tries several such arrangements, and the plan takes the largest.
//
// The figure is an upper bound with room to spare. Per node the replay counts tables and a
// search tree, and the solver keeps its nodes in blocks, which take less: its heap is 0.4 to
// 0.75 of the figure. It stays at that because tiles are cut by it (meshTiles.js
// planMeshTiles): a smaller one would cut other tiles, which make another mesh.

const pow2 = (n) => 2 ** Math.ceil(Math.log2(n))

/** A heap as the solver's allocator keeps it (dlmalloc): a block goes to the smallest gap
 *  that holds it, else on top, where the heap grows by the whole block. */
class Heap {
  constructor(bytes) {
    this.bytes = bytes
    this.top = bytes
    this.gaps = [] // { at, size }, never two side by side
  }
  static sized = (bytes) => Math.ceil((bytes + 8) / 16) * 16

  take(bytes) {
    const size = Heap.sized(bytes)
    let gap = null
    for (const g of this.gaps) if (g.size >= size && (!gap || g.size < gap.size)) gap = g
    if (gap) return this.#cut(gap, size)
    if (this.bytes - this.top <= size) this.bytes += size + 65536
    this.top += size
    return { at: this.top - size, size }
  }

  give({ at, size }) {
    const before = this.gaps.find((g) => g.at + g.size === at)
    const after = this.gaps.find((g) => g.at === at + size)
    this.gaps = this.gaps.filter((g) => g !== before && g !== after)
    const gap = { at: before?.at ?? at, size: size + (before?.size ?? 0) + (after?.size ?? 0) }
    if (gap.at + gap.size === this.top) this.top = gap.at
    else this.gaps.push(gap)
  }

  /** `block` (null: none yet) with `bytes`: where it lies if there is room behind it. */
  resize(block, bytes) {
    if (!block) return this.take(bytes)
    const size = Heap.sized(bytes)
    const more = size - block.size
    const end = block.at + block.size
    if (end === this.top && this.bytes - this.top > more) this.top += more
    else {
      const behind = this.gaps.find((g) => g.at === end && g.size >= more)
      if (!behind) {
        const moved = this.take(bytes)
        this.give(block)
        return moved
      }
      this.#cut(behind, more)
    }
    return { at: block.at, size }
  }

  /** A small block in the middle of the largest gap. */
  halve() {
    const gap = this.gaps.reduce((p, q) => (p && p.size >= q.size ? p : q), null)
    if (!(gap?.size > 2 ** 20)) return
    const half = Math.floor(gap.size / 32) * 16
    this.gaps.push({ at: gap.at + half + 64, size: gap.size - half - 64 })
    gap.size = half
  }

  #cut(gap, size) {
    const at = gap.at
    gap.at += size
    gap.size -= size
    if (!gap.size) this.gaps.splice(this.gaps.indexOf(gap), 1)
    return { at, size }
  }
}

/** The heap of one solve in one arrangement (`samples`, `levels`: meshMemory.js octreeLoad).
 *  The bytes are those of the matrices and vectors of crates/mesh, in its order, and for the
 *  nodes those of a table per node, which is more than its blocks take. */
function replay({ samples, levels }, bits, open, { gridFirst, pinned = 0, beside = 0, halved = false, full = false }) {
  const word = bits / 8
  const heap = new Heap(2 ** 20)
  const free = (...blocks) => blocks.forEach((b) => heap.give(b))
  const array = (length, bytes) => {
    let b = null
    for (let room = 4; ; room *= 2) {
      b = heap.resize(b, room * bytes)
      if (room >= length) return b
    }
  }
  const input = [12, 12, 4, 24, 24].map((bytes) => heap.take(bytes * samples))

  // Per node: an entry in the table of the nodes and in that of the cells, its key, the
  // list of its cell; then the search tree (about half a tree node each) and the weight.
  // A table doubles at 7/8 of its slots, and a slot has a byte beside its entry.
  const weights = levels.map(({ nodes: n, ids }) => {
    const tables = gridFirst ? [bits === 64 ? 49 : 41, 33] : [33, bits === 64 ? 49 : 41]
    const held = [null, null]
    let keys = null
    for (let slots = 8, filled = 0; filled < n; slots *= 2) {
      tables.forEach((bytes, t) => {
        const larger = heap.take(slots * bytes)
        if (held[t]) free(held[t])
        held[t] = larger
      })
      keys = heap.resize(keys, 24 * slots)
      const until = Math.min(n, (slots * 7) / 8)
      heap.take((until - filled) * 6 * word)
      filled = until
    }
    // The samples of a cell stand in its list.
    if (ids) heap.take(ids * word)
    const order = heap.take(word * n)
    const boxes = heap.take(48 * n)
    heap.take(40 * n)
    array(0.6 * n, 224)
    free(boxes, order)
    return heap.take(8 * n)
  })
  // The vector field, and the samples in doubles.
  const field = levels.map(({ nodes }) => heap.take(24 * nodes))
  for (const bytes of [8, 24, 24, 8]) heap.take(bytes * samples)
  free(...input)
  if (pinned) heap.take(pinned * levels[0].nodes)

  let coarser = null // the solution of the coarser levels at this one
  for (let l = levels.length - 1; l >= 0; l--) {
    const { nodes, entries, crowd } = levels[l]
    if (halved && l === 0) heap.halve()
    if (beside && l < 2) heap.take(beside * levels[0].nodes)
    const rows = heap.take(word * nodes)
    // The matrix is made at its size, which the solver counts before. A block that the room
    // at the end of the heap misses by a little grows the heap by the whole block.
    if (full && l === 0) heap.top = heap.bytes
    const index = heap.take(word * entries),
      values = heap.take(8 * entries)
    const near = array(Math.min(samples, crowd), 128) // the samples around a node
    const [solution, ...vectors] = [0, 1, 2, 3].map(() => heap.take(8 * nodes))
    free(...vectors, rows, near, index, values, weights[l])
    weights[l] = solution
    if (l > 0) {
      // Made for two places a node, it doubles where a scattered level has more.
      const finer = levels[l - 1]
      let slots = pow2((finer.nodes * 16) / 7)
      let next = heap.take(33 * slots)
      while (slots * 7 < finer.places * 8) {
        const larger = heap.take(33 * (slots *= 2))
        free(next)
        next = larger
      }
      if (coarser) free(coarser)
      coarser = next
    }
  }
  if (open) extract(heap, OPEN_CELLS * 4 ** (levels.length - 1), [...field, coarser].filter(Boolean))
  return heap.bytes
}

/** The surface of `cells` of the finest grid taken out of the solution, with `solved` freed
 *  before: the tables of the cells looked at (three deep), of their corners and of the edges
 *  with a vertex, and the arrays of the vertices, the triangles and the cells to go on from. */
function extract(heap, cells, solved) {
  for (const b of solved) heap.give(b)
  const tables = [
    { each: 3, bytes: 33 },
    { each: 4, bytes: 33 },
    { each: 1, bytes: 29 },
  ]
  const arrays = [
    { each: 1, bytes: 24 },
    { each: 6, bytes: 4 },
    { each: 1, bytes: 24 },
  ]
  for (let done = 2 ** 10; ; done *= 2) {
    const upto = Math.min(done, cells)
    for (const t of tables) {
      const slots = pow2((t.each * upto * 8) / 7)
      if (slots === t.slots) continue
      const larger = heap.take(slots * t.bytes)
      if (t.block) heap.give(t.block)
      Object.assign(t, { block: larger, slots })
    }
    for (const a of arrays) a.block = heap.resize(a.block, pow2(a.each * upto) * a.bytes)
    if (done >= cells) break
  }
}
// Without the support trim the surface goes on past the samples to the
// edge of the octree: this many cells for a square of the widest cells' side, at most (23 to
// 395 over six scenes).
const OPEN_CELLS = 400

// The arrangements: the order in which two tables grow, which follows the samples, and small
// blocks that stay, in bytes per node of the finest level: `pinned` between the octree and
// the matrices, `beside` before each of the two largest matrices, `halved` in the middle of
// the gap that the last matrix finds; `full`: the heap ends at its last block when the last
// matrix is made.
const ARRANGEMENTS = [false, true].flatMap((gridFirst) => [
  ...[0, 2, 4, 6, 8, 12, 16, 20, 24, 28].map((pinned) => ({ gridFirst, pinned })),
  ...[1, 2, 3, 4, 5, 6].map((beside) => ({ gridFirst, beside })),
  { gridFirst, halved: true },
  { gridFirst, full: true },
])
// For what no arrangement has. 195 solves of the former solver, which kept its nodes in
// tables, in Chrome 159, in both builds: three aerial scenes and an object at two qualities,
// parts of their clouds, surfaces that nothing ends, three made clouds and 72 random ones, from
// 17 thousand to 4.3 million nodes. None passed the figure with it; the scenes and their parts
// peaked at 0.92 to 0.98 of it.
const MARGIN = 1.02

/** Whether the surface of a solve with these arguments goes on past the samples: the support
 *  trim ends it a few cells from them. A distance trim can be as wide as the scene. */
export const isOpen = ({ densityRatio }) => !(densityRatio > 0)

/** The most the heap of a solve of `load` (meshMemory.js octreeLoad) grows to in the 32- or
 *  64-bit build. `open`: isOpen. */
export const poissonHeapBytes = (load, bits, { open = false } = {}) =>
  Math.ceil(MARGIN * Math.max(...ARRANGEMENTS.map((a) => replay(load, bits, open, a))))
