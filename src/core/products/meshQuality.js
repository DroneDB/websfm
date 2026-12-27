// A Poisson solver that does not get the memory it needs all the same: which stops mean
// that, and the mark that tells the store what would do.

const MARK = 'mesh-solve-memory'

// Whether a trapped solver ran out of memory, from the crate's panic message
// (`last_panic`): a failed allocation aborts without one, and an array past what the
// build can address panics with `capacity overflow`. Any other panic is a bug.
export const solverOutOfMemory = (panic) => !panic || /capacity overflow/i.test(panic)

// The code of a solve's error where the threaded solver failed: the store sends it again,
// without threads, to a fresh worker (stores/reconstruction/meshRun.js), which ends the
// stopped solver and its heap with the old one.
export const THREADS_FAILED = 'mesh-threads'

// A worker's error crosses to the page as its text alone, so the text carries the octree
// depth, the memory needed and the build (`bits`) that solves it in that (0: none does). A
// trap stays the trap it was: its worker is still replaced.
export function markSolveMemory(err, { depth, bits = 0, needBytes }) {
  err.message =
    `the surface at octree depth ${depth} needs more memory than the solver gets ` +
    `[${MARK} depth=${depth} bits=${bits} need=${Math.round(needBytes)}] (${err.message})`
  return err
}

// → { depth, bits, needBytes } for an error marked so, else null.
export function solveMemoryNeed(err) {
  const m = new RegExp(`\\[${MARK} depth=(\\d+) bits=(\\d+) need=(\\d+)\\]`).exec(err?.message ?? '')
  if (!m) return null
  const [depth, bits, needBytes] = m.slice(1).map(Number)
  return { depth, bits, needBytes }
}
