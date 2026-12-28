// Put the run's model back as it was: a registration that the check refuses must leave no
// trace, so what a sweep, a fold and a plain global solve change is kept before them.

// → a call that puts a Map or a Set back as it is now, in its order.
export function keepCollection(collection) {
  const kept = [...collection]
  return () => {
    collection.clear()
    for (const e of kept) collection instanceof Map ? collection.set(e[0], e[1]) : collection.add(e)
  }
}

// → one call that runs all of `restores`.
export const restoreAll = (restores) => () => restores.forEach((restore) => restore())

// → a call, to run at most once, that puts the model back as it is now.
//   tracks       the track store          images       their keypoint views
//   gcps         their marks              collections  Maps and Sets
//   lists        arrays that only grow    parts        holders of their own state, each with
//                                                      checkpoint() (null: there is none)
export function modelCheckpoint({ tracks, images, gcps = [], collections = [], lists = [], parts = [] }) {
  // A view is replaced when a lens changes, never edited; a mark is moved in place.
  const views = images.map((img) => img.kp)
  const marks = gcps.flatMap((g) => g.observations ?? []).map((o) => [o, o.px, o.py])
  const lengths = lists.map((list) => list.length)
  const restores = [
    tracks.snapshot(),
    ...collections.map(keepCollection),
    ...parts.filter(Boolean).map((part) => part.checkpoint()),
  ]
  return () => {
    restoreAll(restores)()
    images.forEach((img, i) => (img.kp = views[i]))
    for (const [o, px, py] of marks) Object.assign(o, { px, py })
    lists.forEach((list, i) => (list.length = lengths[i]))
  }
}
