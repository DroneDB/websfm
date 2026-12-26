// Which camera positions a reconstruction held to. Taken when it starts: a later stage may
// turn positions on again to place the finished model. Plain data in and out.

/** In the bench tables' words (scripts/bench/suites/scoreboard.mjs ▸ positions). */
const WORDS = { exif: 'EXIF', imported: 'reference file' }

/** What is told of a model whose positions one reconstruction of this run does not tell. */
export const UNKNOWN_POSITIONS = { posePriors: null, posePriorsCount: null, positionsInSolve: null }

/**
 * Only the positions that the solver takes count (core/sfm/cameraPriors.js): those that are
 * on, have three coordinates and belong to a photo of the project.
 * @param {{ enabled?: boolean, source?: string, imageId: unknown, x: number, y: number, z: number }[]} poses
 * the project's camera positions
 * @param {{ id: unknown }[]} images the project's photos
 * @param {boolean} posePriors the setting of the reconstruction
 * @returns {{ posePriors: boolean, posePriorsCount: number, positionsInSolve: string }}
 * `positionsInSolve`: 'EXIF', 'reference file', both with their counts, or 'none'
 */
export function positionsInSolve(poses, images, posePriors) {
  const photos = new Set(images.map((i) => i.id))
  const taken = (p) => p.enabled !== false && [p.x, p.y, p.z].every(Number.isFinite) && photos.has(p.imageId)
  const counts = {}
  for (const p of poses.filter(taken)) counts[p.source ?? 'imported'] = (counts[p.source ?? 'imported'] ?? 0) + 1
  const parts = Object.entries(counts).map(([source, n]) => [WORDS[source] ?? source, n])
  return {
    posePriors: !!posePriors,
    posePriorsCount: parts.reduce((a, [, n]) => a + n, 0),
    positionsInSolve:
      parts.length > 1 ? parts.map(([word, n]) => `${word} ${n}`).join(' + ') : (parts[0]?.[0] ?? 'none'),
  }
}

/**
 * What to remember of a reconstruction that ended: { model, positions }. A model keeps its
 * stamp when photos are added to it, or when the run failed and left it as it was: it is then
 * the work of the runs before too, and only what they agree on can be told of it.
 * @param {object} o
 * @param {string | null} o.before stamp of the main model before the run, `after`: after it
 * @param {string | null} o.after
 * @param {{ model: string | null, positions: object } | null} o.earlier what was remembered before
 * @param {object} o.positions of this run (positionsInSolve)
 */
export function solveRecord({ before, after, earlier, positions }) {
  const known =
    before == null ||
    after !== before ||
    (earlier?.model === before &&
      earlier.positions.posePriors === positions.posePriors &&
      earlier.positions.posePriorsCount > 0 === positions.posePriorsCount > 0)
  return { model: after, positions: known ? positions : UNKNOWN_POSITIONS }
}
