// The order of the pairs in the match store during a run. Readers go by that order (the
// solve takes its pairs in it, and the columns of the saved document are written in it),
// so it follows from the run's list and never from which pair was taken or ended first.
// Each pair of a run has its place from the start: a pair that no processor has taken yet
// holds it with the status `waiting`, and is neither saved nor counted.

import { isPersistedMatchEntry } from './matchStorage.js'

export const WAITING = 'waiting'

/** What stands in the store for a pair that is not matched yet. */
export function waitingEntry(pairId) {
  const [idA, idB] = pairId.split('--')
  return { idA, idB, rawCount: 0, inlierCount: 0, F: null, nMatches: 0, src: null, status: WAITING, weak: false }
}

/**
 * The pairs of a store in the order of a run: some of the pairs that are not the run's, then
 * the run's in the order of its list, then the rest (a wider run's), then the ones that
 * bridge repair added to the run before it stopped (`added`, in their order).
 * @param {Iterable<[string, {status: string}]>} entries  the store as it is
 * @param {string[]} ids  the pair ids of the run, in its order
 * @param {number|null} [before]  how many saved pairs that are not the run's come first, as
 *   the run found them when it started; null: the ones in front of the run's first pair now
 * @returns {{ order: string[], before: number }}
 */
export function runOrder(entries, ids, before = null, added = []) {
  const own = new Set([...ids, ...added])
  const first = [],
    last = []
  let saved = 0,
    met = false
  for (const [pid, entry] of entries) {
    if (own.has(pid)) {
      met = true
      continue
    }
    const inFront = before == null ? !met : saved < before
    if (inFront && isPersistedMatchEntry(entry)) saved++
    ;(inFront ? first : last).push(pid)
  }
  return { order: [...first, ...ids, ...last, ...added], before: saved }
}
