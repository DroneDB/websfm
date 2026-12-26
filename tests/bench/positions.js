// Which camera positions a reconstruction held to. Taken when it starts: a later stage may
// turn positions on again to place the finished model. Plain data in and out.

/** In the bench tables' words (scripts/bench/suites/scoreboard.mjs ▸ positions). */
const WORDS = { exif: 'EXIF', imported: 'reference file' }

/** What is told of a model that this run did not reconstruct, or has changed since. */
export const UNKNOWN_POSITIONS = { posePriors: null, posePriorsCount: null, positionsInSolve: null }

/**
 * @param {{ enabled?: boolean, source?: string }[]} poses the project's camera positions
 * @param {boolean} posePriors the setting of the reconstruction
 * @returns {{ posePriors: boolean, posePriorsCount: number, positionsInSolve: string }}
 * `positionsInSolve`: 'EXIF', 'reference file', both with their counts, or 'none'
 */
export function positionsInSolve(poses, posePriors) {
  const counts = {}
  for (const p of poses)
    if (p.enabled !== false) counts[p.source ?? 'imported'] = (counts[p.source ?? 'imported'] ?? 0) + 1
  const parts = Object.entries(counts).map(([source, n]) => [WORDS[source] ?? source, n])
  return {
    posePriors: !!posePriors,
    posePriorsCount: parts.reduce((a, [, n]) => a + n, 0),
    positionsInSolve:
      parts.length > 1 ? parts.map(([word, n]) => `${word} ${n}`).join(' + ') : (parts[0]?.[0] ?? 'none'),
  }
}
