// The closing line of a matching run (stores/matching/matchAll.js): what the pairs came
// to. A pair that could not be matched at all (keypoints or descriptors missing, a
// worker error) has status 'error' and its own error line; the run counts them, and a
// run in which every pair failed closes as an error, not as a success with nothing in it.
import { pluralize } from '../textFormat.js'

const en = (n) => n.toLocaleString('en')
const mean = (list) => (list.length ? list.reduce((s, r) => s + r, 0) / list.length : 0)

/** The counts of a run before its first pair. */
export const noOutcomes = () => ({
  matched: 0,
  weak: 0,
  rejected: 0,
  skipped: 0,
  gated: 0,
  inliers: 0,
  ratios: [],
  degenerate: 0,
  siblingMerged: 0,
  siblingAmbiguous: 0,
  stationary: 0,
})

/** Count the outcome of a done pair in (`by` 1), or out again (-1). */
export function countOutcome(stats, entry, by) {
  stats.stationary += by * (entry.stationaryDropped ?? 0)
  stats.siblingMerged += by * (entry.siblingMerged ?? 0)
  stats.siblingAmbiguous += by * (entry.siblingAmbiguous ?? 0)
  // Order matters: outcome flags are mutually exclusive but explicit (weak/gated/
  // skipped) so a decoupled raw-skip floor never misclassifies a reject as a skip.
  if (entry.gated) stats.gated += by
  else if (entry.skipped) stats.skipped += by
  else if (entry.weak) stats.weak += by
  else if (entry.inlierCount > 0) {
    stats.matched += by
    stats.inliers += by * entry.inlierCount
    if (entry.rawCount) {
      const ratio = entry.inlierCount / entry.rawCount
      if (by > 0) stats.ratios.push(ratio)
      else stats.ratios.splice(stats.ratios.indexOf(ratio), 1)
    }
    // H/F degeneracy is a per-pair label (planar scene / pure rotation) that no
    // count or ratio gate acts on, so it only ever reached the debug log — yet the
    // run-level SHARE is a first-order diagnostic: how much of the graph is planar
    // or rotation-dominated, where F is not determined. Counted over ACCEPTED
    // pairs only, because that is the exact population where H ran: `hSkipBelow`
    // = minMatches skips H below the accept floor, so any other denominator would
    // dilute the share with pairs that were never evaluated.
    if (entry.degenerate) stats.degenerate += by
  } else stats.rejected += by
}

/** An entry read back from the project: what it does not keep of its outcome follows from what
 *  it does. */
export function completeOutcome(entry, { rawSkipFloor, minMatches, hfDegenerateRatio }) {
  entry.skipped ??= !entry.gated && !(entry.inlierCount > 0) && entry.rawCount < Math.min(rawSkipFloor, minMatches)
  entry.degenerate ??= entry.hfRatio != null && entry.hfRatio >= hfDegenerateRatio
  return entry
}

/** The counts as a run's record keeps them. The degenerate pairs go with their denominator: a
 *  bare count is unreadable without knowing how many pairs H was evaluated on (accepted pairs). */
export const outcomeCounts = (stats) => ({
  accepted: stats.matched,
  weak: stats.weak,
  rejected: stats.rejected,
  skipped: stats.skipped,
  gated: stats.gated,
  inliers: stats.inliers,
  meanInlierRatio: mean(stats.ratios),
  degenerate: stats.degenerate,
  degenerateOf: stats.matched,
})

/**
 * @param {number} pairs  the run's pair count
 * @param {{ matched: number, weak: number, rejected: number, skipped: number, gated: number,
 *   inliers: number, ratios: number[], degenerate: number, stationary: number }} stats
 * @param {{ failed?: number, keptEarlier?: number, worse?: number, seconds: number,
 *   filterStationary?: boolean }} run
 *   keptEarlier: of the failed pairs, those that keep an earlier run's matches, which Match only
 *   new pairs therefore takes for matched; worse: the pairs that keep them as the new ones are worse
 * @returns {{ level: 'success' | 'error', message: string }}
 */
export function matchRunClosing(
  pairs,
  stats,
  { failed = 0, keptEarlier = 0, worse = 0, seconds, filterStationary = false },
) {
  if (pairs > 0 && failed >= pairs) {
    return {
      level: 'error',
      message:
        `Matching failed: none of the ${pluralize(pairs, 'pair')} could be matched (the errors above say why)` +
        ' — run Detect Features again' +
        (keptEarlier ? `; the earlier matches of ${pluralize(keptEarlier, 'pair')} are kept` : ''),
    }
  }
  return {
    level: 'success',
    message:
      `${en(pairs)} pairs matched in ${seconds.toFixed(1)} s: ` +
      `${en(stats.matched)} accepted` +
      `${stats.weak ? `, ${en(stats.weak)} weak (PnP bridges)` : ''}` +
      `, ${en(stats.rejected)} rejected, ${en(stats.skipped)} skipped` +
      `${stats.gated ? `, ${en(stats.gated)} gated (subset pre-test)` : ''}` +
      `${failed ? `, ${en(failed)} failed` : ''}` +
      `${keptEarlier ? ` (${en(keptEarlier)} with their earlier matches: run Match Features with Match only new pairs off to match them again)` : ''}` +
      `${worse ? `, ${en(worse)} not better than before (earlier matches kept)` : ''}` +
      `${filterStationary ? `; ${en(stats.stationary)} stationary putatives dropped` : ''}` +
      `; ${en(stats.inliers)} inliers in all, mean inlier ratio ${mean(stats.ratios).toFixed(2)}` +
      `${
        stats.matched
          ? `, ${stats.degenerate}/${pluralize(stats.matched, 'accepted pair')} H/F-degenerate ` +
            `(${((100 * stats.degenerate) / stats.matched).toFixed(0)}% planar / pure-rotation)`
          : ''
      }`,
  }
}
