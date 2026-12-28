// The finished slabs of a fusion run joined into one dense cloud. Pure.
//
// The points come in the cloud's own order, whatever slabs it was fused in: section by
// section along the tile axis (fusionPlan.js sectionCuts, which follow from the depth maps
// alone), and inside a section by the first pixel that gave each point, map by map. The
// slabs follow the workers and the memory, so where one ends inside a section, the
// section's parts are merged by those pixels. A step that samples the points or adds them
// up in turn then gives the same result on any number of workers.
//
// The cloud goes into shared memory where the page is cross-origin isolated
// (core/bigArray.js sharedArrays, from LOCAL_MIN_BYTES): a worker that later reads it
// (the level-of-detail octree, Build Mesh, the orthophoto) is handed a view, not a copy of
// the whole cloud, and it stays out of the tab's ArrayBuffer pool. Elsewhere it is plain
// arrays, as before.
import { sharedArrays } from '../bigArray.js'

// parts: [{ count, pos: Float32Array(3n), col: Uint8Array(3n), nrm: Float32Array(3n),
// sections? (voxelAccumulator.js finalizeCloud) }], in slab order.

/**
 * The runs of points of `parts` in the cloud's order: [part, from, to]. With `drop`, each
 * part leaves `parts` as it is reached, so it can be collected once its runs are taken.
 */
export function* cloudPartRuns(parts, { drop = false } = {}) {
  let open = [] // the pieces of the section that the last part may not have ended
  function* close() {
    if (open.length === 1) yield [open[0].p, open[0].from, open[0].to]
    else if (open.length) yield* mergePieces(open)
    open = []
  }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (drop) parts[i] = null
    if (!p.sections) {
      yield* close()
      yield [p, 0, p.count]
      continue
    }
    const { first, counts } = p.sections
    let from = 0
    for (let k = 0; k < counts.length; k++) {
      const section = first + k
      if (open.length && open[0].section !== section) yield* close()
      open.push({ p, k, section, from, to: from + counts[k] })
      from += counts[k]
    }
  }
  yield* close()
}

// The parts joined into { count, pos, col, nrm }. A single part is returned as it is. Each
// part is dropped from `parts` once copied.
export function joinCloudParts(parts) {
  if (parts.length === 1) {
    delete parts[0].sections
    return parts[0]
  }
  const n = parts.reduce((s, p) => s + p.count, 0)
  const [pos, col, nrm] = sharedArrays([
    [Float32Array, 3 * n],
    [Uint8Array, 3 * n],
    [Float32Array, 3 * n],
  ])
  let o = 0
  for (const [p, from, to] of cloudPartRuns(parts, { drop: true })) {
    if (from >= to) continue
    pos.set(p.pos.subarray(3 * from, 3 * to), 3 * o)
    col.set(p.col.subarray(3 * from, 3 * to), 3 * o)
    nrm.set(p.nrm.subarray(3 * from, 3 * to), 3 * o)
    o += to - from
  }
  return { count: n, pos, col, nrm }
}

// One section's pieces, each in the order of its first pixels, merged into that order.
// A map's pixels fall in runs into one slab or the next, so whole runs are taken.
function* mergePieces(pieces) {
  const heads = pieces
    .filter((q) => q.to > q.from)
    .map(({ p, k, from }) => {
      const { px, maps, ends } = p.sections
      return { p, px, maps, ends, from, row: k * maps.length, m: 0, at: from, end: from }
    })
  const mapOf = (h) => (h.m < h.maps.length ? h.maps[h.m] : Infinity)
  for (;;) {
    let map = Infinity
    for (const h of heads) map = Math.min(map, mapOf(h))
    if (map === Infinity) return
    // The pieces that have points of this map.
    const live = []
    for (const h of heads) {
      if (mapOf(h) !== map) continue
      h.end = h.from + h.ends[h.row + h.m++]
      if (h.at < h.end) live.push(h)
    }
    while (live.length > 1) {
      let a = live[0],
        other = Infinity // the lowest pixel of the rest
      for (let i = 1; i < live.length; i++) {
        const h = live[i]
        if (h.px[h.at] < a.px[a.at]) {
          other = Math.min(other, a.px[a.at])
          a = h
        } else other = Math.min(other, h.px[h.at])
      }
      let to = a.at + 1
      while (to < a.end && a.px[to] < other) to++
      yield [a.p, a.at, to]
      a.at = to
      if (to === a.end) live.splice(live.indexOf(a), 1)
    }
    for (const h of live) {
      yield [h.p, h.at, h.end]
      h.at = h.end
    }
  }
}
