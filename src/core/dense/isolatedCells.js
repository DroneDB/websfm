// The isolated-cell test of the voxel accumulator on cells `g` merge cells wide
// (voxelAccumulator.js filterIsolated `group` > 1): a tested cell is isolated when the
// (2·radius+1)³ block of g-cells around its own (origin-anchored, so slabs agree) holds
// fewer than `minNeighbors` occupied merge cells besides it.
//
// The occupied cells are counted per g-cell, in blocks of 4×4×4 g-cells behind a hash of
// the block coordinates. A g-cell's count stops at `minNeighbors` + 1, where every test
// that reaches it is decided, so it is a byte. The blocks lie in memory in the order the
// cells opened them, which follows the pixels of the depth maps: counting and testing stay
// in a few cache lines, and most tests are answered by the cell's own g-cell.
//
// The test takes at most `DENSIFY_FILTER_CELL_BYTES` per cell of the accumulator's capacity
// (memBudget.js, the plan counts them), except where one slice of blocks alone needs more. A
// cloud so sparse that its blocks would take more is counted and tested in ranges of blocks,
// one range at a time.

import { localArray, localArrays } from '../bigArray.js'
import { DENSIFY_FILTER_CELL_BYTES } from './memBudget.js'
import { mix32 } from './mix32.js'

const SIDE = 4,
  SHIFT = 2,
  PER_BLOCK = SIDE * SIDE * SIDE
// Blocks there is always room for, whatever the capacity: under 100 KB.
const LEAST_BLOCKS = 1024
// Slots between two calls of `onProgress`.
const PROGRESS_SLOTS = 2 ** 20
// The share of a pass that counting takes; testing takes the rest.
const COUNT_SHARE = 0.3

/**
 * The slots of the isolated cells. `cells` is the accumulator's state: `n` slots of `cap`,
 * their packed keys `keyOf` (−1: a cell of `overflow`, keyed `dix,diy,diz`), their counts
 * `cnt` (0: no cell; pixels = cnt & countMask) and its `grid` { nx, ny, nz, bx, by, bz }.
 * Only cells of at most `maxSupport` pixels inside `within` ({ axis, lo, hi }) are tested;
 * every cell counts as a neighbour. Nothing is changed, so the verdicts do not depend on
 * the order of the cells. `maxBlocks`: tests, to reach the ranges with a small cloud.
 * `onProgress(fraction)`.
 */
export function isolatedGroupedCells(
  { n, cap, keyOf, cnt, countMask, overflow, grid },
  { radius, minNeighbors, maxSupport, within = null, g, maxBlocks = null, onProgress = null },
) {
  const { nx, ny, nz, bx, by, bz } = grid
  const pad = radius + 1
  const cbx = Math.floor(bx / g) - pad,
    cby = Math.floor(by / g) - pad,
    cbz = Math.floor(bz / g) - pad
  // The g-cells of the packed grid, and the blocks that cover them.
  const cnx = Math.ceil(nx / g) + 2 * pad + 1,
    cny = Math.ceil(ny / g) + 2 * pad + 1,
    cnz = Math.ceil(nz / g) + 2 * pad + 1
  const blocks = [Math.ceil(cnx / SIDE), Math.ceil(cny / SIDE), Math.ceil(cnz / SIDE)]
  const [nbx, nby, nbz] = blocks
  const inG = (x, y, z) => x >= 0 && x < cnx && y >= 0 && y < cny && z >= 0 && z < cnz

  // The grid indices of slot s, and from them its g-cell (x, y, z).
  let dix = 0,
    diy = 0,
    diz = 0,
    x = 0,
    y = 0,
    z = 0
  let overflowKeyOf = null
  const decode = (s) => {
    const key = keyOf[s]
    if (key >= 0) {
      const column = Math.floor(key / nz)
      diz = key - column * nz
      dix = Math.floor(column / ny)
      diy = column - dix * ny
    } else {
      overflowKeyOf ??= new Map([...overflow].map(([k, v]) => [v, k]))
      const at = overflowKeyOf.get(s).split(',')
      dix = +at[0]
      diy = +at[1]
      diz = +at[2]
    }
    x = Math.floor((dix + bx) / g) - cbx
    y = Math.floor((diy + by) / g) - cby
    z = Math.floor((diz + bz) / g) - cbz
  }

  // Cells outside the packed grid are all in `overflow`: their g-cells outside the g-grid
  // are counted aside.
  const outside = new Map()
  for (const s of overflow.values()) {
    if (cnt[s] === 0) continue
    decode(s)
    if (!inG(x, y, z)) outside.set(`${x},${y},${z}`, (outside.get(`${x},${y},${z}`) ?? 0) + 1)
  }

  // minNeighbors besides itself.
  const need = minNeighbors + 1
  const Counts = need <= 255 ? Uint8Array : Uint16Array
  // A block: its counts, its key and up to six entries of the index, the old one and the new
  // one while it doubles.
  const blockBytes = PER_BLOCK * Counts.BYTES_PER_ELEMENT + 8 + 24
  let room = maxBlocks ?? Math.max(LEAST_BLOCKS, Math.floor((cap * DENSIFY_FILTER_CELL_BYTES) / blockBytes))
  let counts, keys
  // Untouched pages cost nothing, so the room is taken whole.
  const allocate = () => {
    ;[keys, counts] = localArrays([
      [Float64Array, room],
      [Counts, room * PER_BLOCK],
    ])
  }
  allocate()
  let used = 0
  // Open addressing (linear probing): index[i] = block + 1, 0 = empty; load ≤ ½.
  let index = new Int32Array(1024),
    mask = index.length - 1
  // The block with `key`, or −1 − (the empty position where it belongs).
  const find = (key) => {
    let i = mix32(mix32(Math.floor(key / 4294967296)) ^ (key >>> 0)) & mask
    for (;;) {
      const b = index[i] - 1
      if (b < 0) return -1 - i
      if (keys[b] === key) return b
      i = (i + 1) & mask
    }
  }
  const growIndex = () => {
    index = localArray(Int32Array, 2 * index.length)
    mask = index.length - 1
    for (let b = 0; b < used; b++) index[-1 - find(keys[b])] = b + 1
  }

  // The block coordinate along which the ranges are cut.
  const axis = nbx >= nby && nbx >= nbz ? 0 : nby >= nbz ? 1 : 2
  const along = () => (axis === 0 ? x : axis === 1 ? y : z) >> SHIFT
  // Blocks of neighbours a tested cell may reach past its own.
  const halo = Math.ceil(radius / SIDE)

  // The first and last block along the axis that hold a cell (a cell outside the grid: the
  // nearest block), found by a count over the whole scene.
  let lowest = Infinity,
    highest = -Infinity
  const nearest = () => Math.max(0, Math.min(blocks[axis] - 1, along()))

  // Counts the cells of the blocks [from, to) along the axis; false when they have no room.
  const count = (from, to, report) => {
    counts.fill(0, 0, used * PER_BLOCK)
    index.fill(0)
    used = 0
    const all = from <= 0 && to >= blocks[axis]
    let fits = true,
      lastKey = -1,
      last = 0
    for (let s = 0; s < n; s++) {
      if (report && s % PROGRESS_SLOTS === 0) report((COUNT_SHARE * s) / n)
      if (cnt[s] === 0) continue
      decode(s)
      if (all) {
        const a = nearest()
        if (a < lowest) lowest = a
        if (a > highest) highest = a
      }
      if (!fits || !inG(x, y, z)) continue
      if (!all) {
        const a = along()
        if (a < from || a >= to) continue
      }
      const key = ((x >> SHIFT) * nby + (y >> SHIFT)) * nbz + (z >> SHIFT)
      if (key !== lastKey) {
        let b = find(key)
        if (b < 0) {
          if (used === room) {
            // Over the whole scene the walk goes on, for the blocks that hold a cell.
            if (!all) return false
            fits = false
            continue
          }
          index[-1 - b] = used + 1
          keys[used] = key
          b = used++
          if (2 * used > index.length) growIndex()
        }
        lastKey = key
        last = b
      }
      const o = last * PER_BLOCK + ((((x & 3) << SHIFT) | (y & 3)) << SHIFT) + (z & 3)
      if (counts[o] < need) counts[o]++
    }
    return fits
  }

  // The counts of block b (at block coordinates X, Y, Z) that lie in the cube around (x, y, z).
  const sumBlock = (b, X, Y, Z) => {
    const i0 = Math.max(x - radius, X * SIDE),
      i1 = Math.min(x + radius, X * SIDE + 3)
    const j0 = Math.max(y - radius, Y * SIDE),
      j1 = Math.min(y + radius, Y * SIDE + 3)
    const k0 = Math.max(z - radius, Z * SIDE),
      k1 = Math.min(z + radius, Z * SIDE + 3)
    let sum = 0
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const row = b * PER_BLOCK + ((((i & 3) << SHIFT) | (j & 3)) << SHIFT)
        for (let k = k0; k <= k1; k++) sum += counts[row + (k & 3)]
      }
    return sum
  }

  // Whether the cube around (x, y, z) holds `need` cells: the cell's own g-cell first, then
  // its own block, then the other blocks the cube reaches.
  const keeps = () => {
    const X = x >> SHIFT,
      Y = y >> SHIFT,
      Z = z >> SHIFT
    let sum = 0
    // A cell outside the g-grid has no count of its own, though its block may be one of the
    // grid's: then that block is read with the others.
    const own = inG(x, y, z) ? find((X * nby + Y) * nbz + Z) : -1
    if (own >= 0) {
      if (counts[own * PER_BLOCK + ((((x & 3) << SHIFT) | (y & 3)) << SHIFT) + (z & 3)] >= need) return true
      sum = sumBlock(own, X, Y, Z)
      if (sum >= need) return true
    }
    const X1 = (x + radius) >> SHIFT,
      Y1 = (y + radius) >> SHIFT,
      Z1 = (z + radius) >> SHIFT
    for (let i = (x - radius) >> SHIFT; i <= X1; i++) {
      if (i < 0 || i >= nbx) continue
      for (let j = (y - radius) >> SHIFT; j <= Y1; j++) {
        if (j < 0 || j >= nby) continue
        for (let k = (z - radius) >> SHIFT; k <= Z1; k++) {
          if (k < 0 || k >= nbz || (own >= 0 && i === X && j === Y && k === Z)) continue
          const b = find((i * nby + j) * nbz + k)
          if (b >= 0 && (sum += sumBlock(b, i, j, k)) >= need) return true
        }
      }
    }
    if (outside.size)
      for (let i = x - radius; i <= x + radius; i++)
        for (let j = y - radius; j <= y + radius; j++)
          for (let k = z - radius; k <= z + radius; k++) if (!inG(i, j, k)) sum += outside.get(`${i},${j},${k}`) ?? 0
    return sum >= need
  }

  const isolated = []
  // Tests the cells of the blocks [from, to) along the axis, whose counts are in.
  const test = (from, to, report) => {
    const all = from <= 0 && to >= blocks[axis]
    for (let s = 0; s < n; s++) {
      if (report && s % PROGRESS_SLOTS === 0) report(COUNT_SHARE + ((1 - COUNT_SHARE) * s) / n)
      if (cnt[s] === 0 || (cnt[s] & countMask) > maxSupport) continue
      decode(s)
      if (within) {
        const a = within.axis === 0 ? dix + bx : within.axis === 1 ? diy + by : diz + bz
        if (a < within.lo || a >= within.hi) continue
      }
      if (!all) {
        // A cell outside the grid is tested with the range nearest to it.
        const a = nearest()
        if (a < from || a >= to) continue
      }
      if (!keeps()) isolated.push(s)
    }
  }

  // The blocks the ranges cover: the scene's, then those that hold cells, so that none of the
  // halving is spent on empty space.
  let start = 0,
    end = blocks[axis]
  // Never backwards: a range cut in two is counted again.
  let shown = 0
  const run = (from, to) => {
    const report =
      onProgress && ((f) => onProgress((shown = Math.max(shown, (from - start + (to - from) * f) / (end - start)))))
    if (!count(from - halo, to + halo, report)) cut(from, to)
    // No block in the range or beside it, and no cell outside the grid: nothing to test.
    else if (used || outside.size) test(from, to, report)
  }
  const cut = (from, to) => {
    if (from === 0 && to === blocks[axis]) {
      from = start = lowest
      to = end = highest + 1
    }
    if (to - from > 1) {
      const mid = (from + to) >> 1
      run(from, mid)
      run(mid, to)
    } else {
      // One slice of blocks with its halo is more than the room: it gets more. The arrays are
      // let go before the larger ones are made.
      room *= 2
      used = 0
      keys = counts = null
      allocate()
      run(from, to)
    }
  }
  run(0, blocks[axis])
  return isolated
}
