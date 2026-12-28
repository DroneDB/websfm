// The undo and redo history of hand edits that keep what they replaced (a point edit
// in the 3D view keeps the points it removed). Pure: an entry is the caller's own
// record, with the `bytes` it holds on to; the history only orders and bounds them.
//
// Bounded: at most `maxEntries` steps back, and at most `maxBytes` held by them all (a
// dense cloud's previous points are hundreds of MB), the oldest dropped first. `limits`
// [{ match(entry), keep, maxBytes }] bound one kind more tightly, steps that hold files on
// disk (`diskBytes`): `keep` of them whatever they hold, and more only while what they all
// hold stays within its `maxBytes`. `lineOf(entry)`: what a step changes. A bound of one
// kind may drop a step between others, and those of the same line beyond it then go too:
// undoing one of them would jump over what was dropped. A new edit clears the redo side,
// as in every editor.

export function createEditHistory({ maxEntries = 10, maxBytes = 2 ** 30, limits = [], lineOf = null } = {}) {
  let undo = []
  let redo = []
  const bytesOf = (list) => list.reduce((n, e) => n + (e.bytes ?? 0), 0)
  // The step at `at` goes, and those of its line that lie further from the present (both
  // sides hold the next step to take last).
  function drop(list, at) {
    const [gone] = list.splice(at, 1)
    if (!lineOf) return
    for (let i = at - 1; i >= 0; i--) if (lineOf(list[i]) === lineOf(gone)) list.splice(i, 1)
  }
  function trim() {
    while (undo.length > maxEntries) undo.shift()
    while (undo.length > 1 && bytesOf(undo) + bytesOf(redo) > maxBytes) undo.shift()
    while (redo.length > 1 && bytesOf(undo) + bytesOf(redo) > maxBytes) redo.shift()
    for (const { match, keep = 0, maxBytes: most = 0 } of limits) {
      const held = () => [...undo, ...redo].filter(match)
      const over = (list) => list.length > keep && list.reduce((n, e) => n + (e.diskBytes ?? 0), 0) > most
      // With no room of their own they are held to `keep` steps.
      while (most ? over(held()) : held().length > keep) {
        const i = undo.findIndex(match)
        if (i >= 0) drop(undo, i)
        else drop(redo, redo.findIndex(match))
      }
    }
  }
  return {
    /** A new edit: it can be undone, and nothing undone before can be redone. */
    record(entry) {
      undo.push(entry)
      redo = []
      trim()
    },
    /** The edit to undo (taken off the history), or null. The caller undoes it and
     *  hands the way back to `undone`. */
    takeUndo: () => undo.pop() ?? null,
    takeRedo: () => redo.pop() ?? null,
    /** What undoing `entry` left to redo it. */
    undone(entry) {
      redo.push(entry)
      trim()
    },
    /** What redoing left to undo it again (the redo side stays). */
    redone(entry) {
      undo.push(entry)
      trim()
    },
    /** Drop the entries `keep` says no to (their cloud was removed). */
    filter(keep) {
      undo = undo.filter(keep)
      redo = redo.filter(keep)
    },
    /** Every entry held, both sides (what they keep alive). */
    entries: () => [...undo, ...redo],
    clear() {
      undo = []
      redo = []
    },
    /** { undo, redo }: the labels of the next step each way, or null. */
    peek: () => ({ undo: undo.at(-1)?.label ?? null, redo: redo.at(-1)?.label ?? null }),
    get size() {
      return { undo: undo.length, redo: redo.length, bytes: bytesOf(undo) + bytesOf(redo) }
    },
  }
}
