// The heap of a screened Poisson solve (crates/mesh), by a replay of what it allocates. Pure.
//
// A WebAssembly heap never shrinks, and it grows by each block that fits in no gap. Most of
// a solve's is the matrix of the finest level: two arrays that double as they fill, each
// time in a new block while the old one still stands. Whether an array of 2 GiB then falls
// in the gap of the smaller ones or on top of the heap depends on where a few MB of other
// blocks lie, so two octrees with the same counts can differ by a fifth. The replay tries
// several such arrangements, and the plan takes the largest.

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

  #cut(gap, size) {
    const at = gap.at
    gap.at += size
    gap.size -= size
    if (!gap.size) this.gaps.splice(this.gaps.indexOf(gap), 1)
    return { at, size }
  }
}

/** The heap of one solve in one arrangement. `levels`: { nodes, entries }, finest first.
 *  The bytes are those of the structures of crates/mesh, in its order. */
function replay({ samples, levels }, bits, { gridFirst, pinned }) {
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
  const weights = levels.map(({ nodes: n }) => {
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
    const order = heap.take(word * n)
    const boxes = heap.take(48 * n)
    heap.take(40 * n)
    array(0.6 * n, 224)
    free(boxes, order)
    return heap.take(8 * n)
  })
  // The vector field, and the samples in doubles.
  for (const { nodes } of levels) heap.take(24 * nodes)
  for (const bytes of [8, 24, 24, 8]) heap.take(bytes * samples)
  free(...input)
  if (pinned) heap.take(pinned * levels[0].nodes)

  let coarser = null // the solution of the coarser levels at this one
  for (let l = levels.length - 1; l >= 0; l--) {
    const { nodes, entries } = levels[l]
    const rows = heap.take(word * nodes)
    let index = null,
      values = null
    for (let room = 4; ; room *= 2) {
      index = heap.resize(index, room * word)
      values = heap.resize(values, room * 8)
      if (room >= entries) break
    }
    const [solution, ...vectors] = [0, 1, 2, 3].map(() => heap.take(8 * nodes))
    free(...vectors, rows, index, values, weights[l])
    weights[l] = solution
    if (l > 0) {
      const next = heap.take(33 * pow2((levels[l - 1].nodes * 16) / 7))
      if (coarser) free(coarser)
      coarser = next
    }
  }
  return heap.bytes
}

// The arrangements: the order in which two tables grow, which follows the samples, and small
// blocks between the octree and the matrices, in bytes per node of the finest level.
const PINNED = [0, 2, 4, 6, 8, 12, 16, 20, 24, 28]
const ARRANGEMENTS = [false, true].flatMap((gridFirst) => PINNED.map((pinned) => ({ gridFirst, pinned })))
// For what no arrangement has. 46 solves of three aerial scenes and a close-range one, whole
// and in parts, from 70 thousand to 4.3 million nodes in both builds (Chrome 159), peaked at
// 0.75 to 1.00 of the figure with it; nine of them were measured after it was set.
const MARGIN = 1.02
// Coarser levels than this hold too little to matter.
const LEAST_NODES = 1000
const MOST_LEVELS = 16

/**
 * The most the heap of a solve grows to. `load` (meshMemory.js octreeLoad): { samples,
 * nodes, entries, coarser: { nodes, entries } } of the two finest levels; those above them
 * shrink alike. `bits`: 32 or 64, the build.
 */
export function poissonHeapBytes({ samples, nodes, entries, coarser }, bits) {
  const levels = [{ nodes, entries }]
  const [fewerNodes, fewerEntries] = [coarser.nodes / nodes, coarser.entries / entries]
  for (let l = coarser; l.nodes > LEAST_NODES && levels.length < MOST_LEVELS;) {
    levels.push(l)
    l = { nodes: Math.ceil(l.nodes * fewerNodes), entries: Math.ceil(l.entries * fewerEntries) }
  }
  return Math.ceil(MARGIN * Math.max(...ARRANGEMENTS.map((a) => replay({ samples, levels }, bits, a))))
}
