// What a 3D view keeps of the clouds it was handed. A computed cloud lets its arrays go
// once its octree holds them, also while the view is hidden and is handed nothing: what
// the view keeps must not hold them on.

/** Of the clouds with cameras, what the view reads later: the cameras and the tie points. */
export const cameraParts = (clouds) =>
  clouds.filter((c) => c.cameras?.size).map(({ cameras, points }) => ({ cameras, points }))

/** The clouds of `now` that have let their arrays go since `before`. */
export const letGoSince = (now, before) =>
  now.filter((c) => c.kind === 'dense' && !c.pos && before.some((b) => b.id === c.id && b.pos))

/**
 * The records `released` (without their arrays) in place of those in `kept`; the layers of
 * those clouds are taken out of `layers` (id → layer) and handed to `drop`. → the new list
 */
export function dropArrays(kept, layers, released, drop) {
  const now = new Map(released.map((c) => [c.id, c]))
  for (const id of now.keys()) {
    const layer = layers.get(id)
    if (!layer) continue
    drop(layer)
    layers.delete(id)
  }
  return kept.map((c) => now.get(c.id) ?? c)
}
