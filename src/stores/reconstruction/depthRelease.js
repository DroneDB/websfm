// The geometric pass stages its planes beside the first pass's (utils/opfs/depth.js). Each
// takes the place of the first-pass plane as soon as no map still reads that one, so the disk
// does not come to hold two sets of maps.
//
// A map's first-pass cost and normals are read by its own geometric map alone; its depth
// also by the maps that it is a source of. Which geometric maps are stored is what the run
// journal ON DISK lists: a tab that dies after a release continues from that journal, so no
// map that it makes again reads a plane that is gone.

import { isAsking } from '../../utils/storageFull.js'

/**
 * `metas`: the first-pass maps. `kept` (Set of uuids): maps that are final already and that
 * the pass does not make. `promote(uuids, keys)` moves staged planes into place.
 * → { release(stored), settled() }. `release` takes the uuids that the journal on disk
 * lists and settles once what that frees is in place, one call after another; `settled` once
 * every call made so far has ended.
 */
export function createFirstPassRelease({ metas, kept, promote }) {
  const all = metas.map((m) => m.uuid)
  // A map that does not name its sources may read any.
  const made = metas.filter((m) => !kept.has(m.uuid)).map((m) => ({ uuid: m.uuid, reads: m.sources ?? all }))
  const releasedOwn = new Set(),
    releasedDepth = new Set()
  let last = Promise.resolve()
  function release(stored) {
    const next = last.then(async () => {
      // Not while the project may be moving to a folder: the next call takes these too.
      if (isAsking()) return
      const listed = new Set(stored)
      const read = new Set(made.filter((m) => !listed.has(m.uuid)).flatMap((m) => m.reads))
      const own = stored.filter((u) => !releasedOwn.has(u))
      const depth = stored.filter((u) => !read.has(u) && !releasedDepth.has(u))
      if (own.length) await promote(own, ['cost', 'nrm'])
      for (const u of own) releasedOwn.add(u)
      if (depth.length) await promote(depth, ['depth'])
      for (const u of depth) releasedDepth.add(u)
    })
    last = next.catch(() => {})
    return next
  }
  return { release, settled: () => last }
}
