// How a tiled orthophoto visits its maps: block groups, the visit sequence, the
// replayed MIN cache that prices a grouping. ortho.js orthorectifyTiled plans with these.
// Pure: no Vue/Pinia/OPFS/DOM.
import { NO_LABEL } from './orthoWindow.js'

// Blocks in groups of about `size`: a rectangle of neighbouring blocks (squarer is
// better — fewer maps on its rim), the groups in serpentine row order so the next group
// starts beside the last one. Each group lists block indices in row-major order.
export function blockGroups(nbx, nby, size) {
  const n = Math.max(1, Math.min(nbx * nby, Math.floor(size) || 1))
  let gx = Math.min(nbx, Math.max(1, Math.round(Math.sqrt(n))))
  let gy = Math.min(nby, Math.max(1, Math.floor(n / gx)))
  if (gx * gy < n && gx < nbx) gx = Math.min(nbx, Math.ceil(n / gy))
  const groups = []
  for (let ty = 0, row = 0; ty < nby; ty += gy, row++) {
    const xs = []
    for (let tx = 0; tx < nbx; tx += gx) xs.push(tx)
    if (row % 2) xs.reverse()
    for (const tx of xs) {
      const g = []
      for (let by = ty; by < Math.min(nby, ty + gy); by++)
        for (let bx = tx; bx < Math.min(nbx, tx + gx); bx++) g.push(by * nbx + bx)
      groups.push(g)
    }
  }
  return groups
}

// The order passes `from` … `to` − 1 visit maps: per group, per pass, the group's maps,
// ascending on even passes, descending on odd ones (each pass starts on what the last left
// cached). A mosaic labels every group first (pass 0), then colours group by group.
const passOrder = (maps, k) => (k % 2 ? [...maps].reverse() : maps)

export function visitSequence(groupMaps, from, to) {
  const seq = []
  for (const maps of groupMaps) for (let k = from; k < to; k++) for (const mi of passOrder(maps, k)) seq.push(mi)
  return seq
}

// P6: the group size that reads the fewest depth maps (a photo is decoded once whatever the
// groups: orthoPhotos.js), each candidate's visit sequence replayed through a
// farthest-next-use cache (the run's own policy) of what the cache keeps after the group's
// working planes. `entrySizes`: each map's bytes as the run reads it; without, every entry is
// `entryBytes`. A larger group must save ≥ 3 %: it holds more memory for less cache. `most`:
// the most blocks of a group (the kernel's memory holds them all, orthoKernel.js).
// → { size, predicted: { [size]: map reads } }
// `owners` (per block, the Set of maps the graph cut gives part of it): a mosaic's colour
// passes read only those maps — of the 238 that see a quarry block at long side 12,000 a
// few dozen own any of it.
export function chooseGroupSize(
  nbx,
  nby,
  blocks,
  passes,
  mosaic,
  { cacheBytes, blockBytes, entryBytes, mapsResident = false, entrySizes = null, owners = null, most = Infinity },
) {
  const nBlocks = nbx * nby
  const predicted = {}
  let best = { size: 1, cost: Infinity }
  if (!(entryBytes > 0) || mapsResident) return { size: 1, predicted }
  for (const size of [1, 2, 4, 6, 9, 12, 16, 20, 25, 30, 36, 49, 64]) {
    if (size > 1 && (size > nBlocks || size > most)) break
    const room = cacheBytes - (size - 1) * blockBytes
    if (room < entryBytes) break
    const groupList = blockGroups(nbx, nby, size)
    const groupMaps = groupList.map((g) => unionMaps(g.map((bi) => blocks[bi])))
    const stages = mosaic
      ? [
          [0, 1],
          [1, passes],
        ]
      : [[0, passes]]
    // One list of every visit: with thousands of photos hundreds of thousands, which are
    // never passed as arguments.
    const seq = stages.flatMap(([from, to]) => visitSequence(groupMaps, from, to))
    const reads = [] // whether the visit reads its map, or only moves its next use
    for (const [from, to] of stages) {
      for (let gi = 0; gi < groupMaps.length; gi++) {
        const own = owners && from > 0 ? new Set(groupList[gi].flatMap((bi) => [...owners[bi]])) : null
        for (let k = from; k < to; k++) for (const mi of passOrder(groupMaps[gi], k)) reads.push(!own || own.has(mi))
      }
    }
    const cost = replayCache(seq, reads, room, (mi) => entrySizes?.[mi] ?? entryBytes)
    predicted[size] = cost
    if (cost < best.cost * 0.97) best = { size, cost }
  }
  return { size: best.size, predicted }
}

// The map reads of a visit sequence through a cache of `cap` bytes that evicts the entry
// wanted farthest ahead. `bytesOf(mi)`: a map's size.
function replayCache(seq, reads, cap, bytesOf) {
  const next = new Float64Array(seq.length),
    seen = new Map()
  for (let p = seq.length - 1; p >= 0; p--) {
    next[p] = seen.get(seq[p]) ?? Infinity
    seen.set(seq[p], p)
  }
  const cache = new Map() // mi → its next visit
  let count = 0,
    held = 0
  const drop = (mi) => {
    cache.delete(mi)
    held -= bytesOf(mi)
  }
  for (let p = 0; p < seq.length; p++) {
    const mi = seq[p]
    if (!cache.has(mi)) {
      if (!reads[p]) continue
      count++
      held += bytesOf(mi)
    }
    cache.set(mi, next[p])
    if (next[p] === Infinity) drop(mi)
    while (held > cap && cache.size) {
      let worst = -1,
        far = -Infinity
      for (const [k, at] of cache)
        if (at > far) {
          far = at
          worst = k
        }
      drop(worst)
    }
  }
  return count
}

// The maps the graph cut (its coarse label grid) gives a part of block b's window, of
// those the block sees.
export function ownersFromCut({ labels, grid: { f, cw } }, b) {
  const sees = new Set(b.maps),
    own = new Set()
  const c0 = Math.floor(b.ex0 / f),
    c1 = Math.floor((b.ex0 + b.ew - 1) / f)
  const r0 = Math.floor(b.ey0 / f),
    r1 = Math.floor((b.ey0 + b.eh - 1) / f)
  for (let r = r0; r <= r1; r++)
    for (let c = c0; c <= c1; c++) {
      const l = labels[r * cw + c]
      if (l !== NO_LABEL && sees.has(l)) own.add(l)
    }
  return own
}

/** The groups dealt out in at most `workers` contiguous runs of about equal `work` (per
 *  group): neighbouring groups share maps, so each worker's cache carries over. */
export function dealGroupRuns(work, workers) {
  const total = work.reduce((a, b) => a + b, 0)
  const runs = []
  let run = [],
    sum = 0
  for (let gi = 0; gi < work.length; gi++) {
    run.push(gi)
    sum += work[gi]
    if (runs.length < workers - 1 && sum >= (total * (runs.length + 1)) / workers) {
      runs.push(run)
      run = []
    }
  }
  if (run.length) runs.push(run)
  return runs
}

// The maps any of these blocks sees, ascending.
export function unionMaps(blocks) {
  const set = new Set()
  for (const b of blocks) for (const mi of b.maps) set.add(mi)
  return [...set].sort((a, b) => a - b)
}

export function viewBytes(m) {
  let n = 0
  for (const v of Object.values(m)) if (ArrayBuffer.isView(v)) n += v.byteLength
  return n
}
