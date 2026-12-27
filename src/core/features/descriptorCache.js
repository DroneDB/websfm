// matchAll's per-run descriptor cache: each image's descriptors load from project
// storage once per run instead of once per pair, but do not stay resident for the
// whole run. Holding every image was 10 MB per 20 k-keypoint SIFT image: 50 GB at
// 5 000 images.
//
// Two releases keep it bounded:
//   • reference counts: an image's entries are dropped after its last pair, known up
//     front from the run's pair list (`take(i)` as pair i starts, `release(i)` after it);
//   • a byte budget: over it, the resolved entry whose next pair is furthest ahead goes
//     first (Belady's MIN, as the dense fusion and orthophoto caches evict). The run
//     takes its pairs from the front of the list, or from both ends when the CPU helps the
//     GPU (stores/matching/pairQueue.js), so the next use of every image is known. Least
//     recently used was the old rule, and an exhaustive pair list sweeps the block row by
//     row: once its descriptors outgrew the budget, every pair missed.
//     PUTI at 4,000 px (444 photos, 4.4 GB of descriptors, 2 GiB) loaded them 71,313
//     times for 98,346 pairs, and the loads were most of matching's time.
//
// An entry is an image's descriptors (key = its uuid) or something derived from them
// that is worth keeping on its own, such as its subset-gate sample (key = anything,
// `owner` = the image's uuid): it lives and is released with its owner, and counts
// toward the same budget, but goes only after every full descriptor set that has a pair
// left, because it is small and saves the full load. Entries with no pair left (or not in
// the pair list) go first, full sets before derived ones; a tie goes least recently used
// first.
//
// The GPU worker's cache of the same descriptors (workers/gpu/matchGpu.js) drops by the
// same rule (`evictionVictim`, over the same pair list).
//
// It stores PROMISES (concurrent pairs sharing an image must share one load), so an
// entry's bytes count once it resolves: `byteLength` of the value.
/**
 * The positions of each image's pairs in a run's pair list, ascending: what says when an
 * image is used next.
 * @param {ArrayLike<string|number>} ends  the list flat, two images (uuids, or indices)
 *   a pair, in the order the run takes the pairs
 * @returns {Map<string|number, number[]>}
 */
export function pairPositions(ends) {
  const uses = new Map()
  for (let i = 0; i < ends.length; i++) {
    let list = uses.get(ends[i])
    if (!list) uses.set(ends[i], (list = []))
    list.push(i >> 1)
  }
  return uses
}

/**
 * A pair list as the GPU worker takes it, without a string or an array for each pair:
 * every image's uuid once, and two indices into them a pair.
 * @param {Array<[{uuid: string}, {uuid: string}]>} pairs
 * @returns {{ids: string[], pairs: Uint32Array}}
 */
export function indexPairs(pairs) {
  const index = new Map()
  const of = ({ uuid }) => {
    let i = index.get(uuid)
    if (i === undefined) index.set(uuid, (i = index.size))
    return i
  }
  const ends = new Uint32Array(pairs.length * 2)
  pairs.forEach(([a, b], p) => {
    ends[2 * p] = of(a)
    ends[2 * p + 1] = of(b)
  })
  return { ids: [...index.keys()], pairs: ends }
}

// What the worker holds of such a list for each pair: its two indices and its position in
// two images' lists (32 B measured in V8 without pointer compression, less in a browser).
export const PAIR_ORDER_BYTES = 32

// Ranks of `evictionVictim`, above any position in a pair list: a full set goes before a
// derived entry, and one with no next use before every one that has.
const FULL_RANK = 2 ** 40
const UNUSED_RANK = 2 ** 41

/**
 * The key of the entry a cache over its budget drops first: one with no next use (full
 * descriptors before entries derived from them), else full descriptors before derived
 * entries and then the one used furthest ahead. A tie goes to the first in the map (the
 * least recently used, where the map is kept in use order). Undefined when `skip` holds
 * every entry.
 * @param {Map<string, {owner: string, derived: boolean}>} entries
 * @param {(owner: string) => number} nextUse  Infinity: no use left, or none known
 * @param {(key: string, entry: object) => boolean} skip  entries that must stay
 */
export function evictionVictim(entries, nextUse, skip) {
  let victim,
    victimRank = -1
  for (const [key, e] of entries) {
    if (skip(key, e)) continue
    const next = nextUse(e.owner)
    const full = e.derived ? 0 : 1
    const rank = next === Infinity ? UNUSED_RANK + full : full * FULL_RANK + next
    if (rank > victimRank) {
      victim = key
      victimRank = rank
    }
  }
  return victim
}

export function createDescriptorCache({ pairs = [], budgetBytes = 1024 ** 3 } = {}) {
  // Each image's pairs that are not released yet lie between its `lo` and its `hi`.
  const uses = new Map()
  for (const [uuid, at] of pairPositions(pairs.flatMap(([a, b]) => [a.uuid, b.uuid])))
    uses.set(uuid, { at, lo: 0, hi: at.length - 1 })
  const taken = new Uint8Array(pairs.length)
  const released = new Uint8Array(pairs.length)
  // The first and the last pair nobody has taken. The last one of the list stays free until
  // the end where the pairs go from the front alone.
  let front = 0,
    back = pairs.length - 1
  const nextUse = (uuid) => {
    const u = uses.get(uuid)
    if (!u || u.lo > u.hi) return Infinity
    const fromFront = u.at[u.lo]
    if (back === pairs.length - 1 || back < front) return fromFront
    // As far from the back as this position is from the front.
    return Math.max(0, Math.min(fromFront, front + back - u.at[u.hi]))
  }

  const entries = new Map() // key → { promise, bytes, owner, derived } in use order (LRU first)
  let bytes = 0,
    loads = 0,
    hits = 0,
    evictions = 0,
    loadedBytes = 0,
    readMs = 0,
    convertMs = 0,
    byteLoads = 0,
    peak = 0

  const drop = (key, e) => {
    entries.delete(key)
    if (e.bytes != null) bytes -= e.bytes
  }
  const loading = (key, e) => e.bytes == null
  const evict = () => {
    while (bytes > budgetBytes) {
      const key = evictionVictim(entries, nextUse, loading)
      if (key === undefined) return
      drop(key, entries.get(key))
      evictions++
    }
  }
  return {
    has: (key) => entries.has(key),
    get(key) {
      const e = entries.get(key)
      if (!e) return undefined
      hits++
      entries.delete(key)
      entries.set(key, e) // most recently used
      return e.promise
    },
    // `owner`: the image an entry derived from it belongs to (default: the key itself,
    // an image's own descriptors).
    set(key, promise, { owner = key } = {}) {
      const derived = owner !== key
      if (!derived) loads++
      const old = entries.get(key)
      if (old) drop(key, old)
      const e = { promise, bytes: null, owner, derived }
      entries.set(key, e)
      promise.then(
        (d) => {
          if (entries.get(key) !== e) return
          e.bytes = d?.byteLength ?? 0
          if (!derived) loadedBytes += e.bytes
          bytes += e.bytes
          if (bytes > peak) peak = bytes
          evict()
        },
        () => {
          if (entries.get(key) === e) entries.delete(key)
        },
      )
    },
    // Pair `i` of the list starts.
    take(i) {
      taken[i] = 1
      while (front < pairs.length && taken[front]) front++
      while (back >= 0 && taken[back]) back--
    },
    // Pair `i` finished: drop the entries of its images that no pair needs any more.
    release(i) {
      released[i] = 1
      for (const { uuid } of pairs[i]) {
        const u = uses.get(uuid)
        while (u.lo <= u.hi && released[u.at[u.lo]]) u.lo++
        while (u.lo <= u.hi && released[u.at[u.hi]]) u.hi--
        if (u.lo <= u.hi) continue
        for (const [key, e] of entries) if (e.owner === uuid) drop(key, e)
      }
    },
    // Where a load's time went (pairMatch loadDesc): the storage read, the conversion.
    noteLoad(t) {
      readMs += t.readMs ?? 0
      convertMs += t.convertMs ?? 0
      if (t.bytes) byteLoads++
    },
    stats: () => ({
      loads,
      byteLoads,
      hits,
      evictions,
      loadedBytes,
      readMs,
      convertMs,
      budgetBytes,
      peakBytes: peak,
      residentBytes: bytes,
    }),
  }
}
