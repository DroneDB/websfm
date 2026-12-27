// Which maps of a run can be judged by the cross-view filter while others are still being
// made: a map once its own planes and those of every view it is judged against are final
// (geomFilter.js createViewFinder). Pure; a map is known by its index.

export function createFilterSchedule() {
  const final = new Set()
  const waiting = new Map() // index → the views it waits for, in the order it became final
  return {
    // Map `i` will not change any more. `views` when it is to be judged: what it reads.
    final(i, views = null) {
      final.add(i)
      if (views) waiting.set(i, views)
    },
    // Up to `max` maps that can be judged now, which are not given out again.
    take(max) {
      const ready = []
      for (const [i, views] of waiting) {
        if (ready.length >= max) break
        if (!views.every((v) => final.has(v))) continue
        ready.push({ i, views })
        waiting.delete(i)
      }
      return ready
    },
  }
}
