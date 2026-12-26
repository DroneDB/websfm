// A Poisson solver that ran out of memory all the same: which stops mean that, and the
// mark that has the store build the mesh at a lower octree depth.

const MARK = 'mesh-needs-lower-quality'

// Whether a trapped solver ran out of memory, from the crate's panic message
// (`last_panic`): a failed allocation aborts without one, and an array past what the
// build can address panics with `capacity overflow`. Any other panic is a bug.
export const solverOutOfMemory = (panic) => !panic || /capacity overflow/i.test(panic)

// A worker's error crosses to the page as its text alone, so the text carries the octree
// depth that did not fit, and the memory needed and available. `err` stays the trap it was:
// its worker is still replaced.
export function markNeedsLowerQuality(err, { depth, needBytes, availableBytes }) {
  err.message =
    `the surface at octree depth ${depth} needs more memory than the solver gets ` +
    `[${MARK} depth=${depth} need=${Math.round(needBytes)} available=${Math.round(availableBytes)}] (${err.message})`
  return err
}

// → { depth, needBytes, availableBytes } for an error marked so, else null.
export function lowerQualityNeed(err) {
  const m = new RegExp(`\\[${MARK} depth=(\\d+) need=(\\d+) available=(\\d+)\\]`).exec(err?.message ?? '')
  return m ? { depth: Number(m[1]), needBytes: Number(m[2]), availableBytes: Number(m[3]) } : null
}
