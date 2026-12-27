// A Web Lock held until released, for work that spans many awaits and worker calls
// (an octree build's temporary files): another tab asks with `ifAvailable` and leaves
// alone what is held. The browser lets go of every lock of a tab that closes or
// crashes, so what such a tab left behind reads as free.
//
// The end of a worker is told by a lock as well: terminate() returns before the worker is
// gone (Chrome lets a busy or waiting one stand for 2 s, and then its own workers for 2 s
// more), and no event says when it is. A worker that shares a lock from before it takes
// what matters until it ends (shareLockForLife) says it: whoever asks for that lock alone
// (whenLockFree) is granted it once the browser has ended them all. No script of theirs
// runs from then on, and their memory goes with no help of anybody. Not so their open files,
// which the browser can keep locked for a moment longer: those are closed before the end.
const PREFIX = 'websfm:'
const lockManager = () => (globalThis.navigator?.locks?.request ? navigator.locks : null)
/** Whether this browser has Web Locks (every page of a secure origin has them). */
export const hasLocks = () => lockManager() !== null

/** Hold `key` until the returned function is called. Without Web Locks it is a no-op. */
export function holdLock(key) {
  const locks = lockManager()
  if (!locks) return () => {}
  let release = () => {}
  const held = new Promise((resolve) => (release = resolve))
  // Queued at once: an `ifAvailable` request made after this one is not granted.
  locks.request(PREFIX + key, () => held).catch(() => {})
  return release
}

/**
 * Run `work()` while holding `key` if nobody holds it; → whether it ran. Without Web
 * Locks, `fallback` says whether to run it.
 */
export async function ifLockFree(key, work, { fallback = true } = {}) {
  const locks = lockManager()
  if (!locks) {
    if (fallback) await work()
    return fallback
  }
  return locks.request(PREFIX + key, { ifAvailable: true }, async (lock) => {
    if (!lock) return false
    await work()
    return true
  })
}

/** Run `work()` while holding `key`, which others may share. Without Web Locks it just runs. */
export async function whileSharingLock(key, work) {
  const locks = lockManager()
  return locks ? locks.request(PREFIX + key, { mode: 'shared' }, () => work()) : work()
}

/** In a worker: share `key` until the worker ends. → once it is held */
export const shareLockForLife = (key) =>
  new Promise((held, failed) => {
    whileSharingLock(key, () => {
      held()
      return new Promise(() => {})
    }).catch(failed)
  })

/**
 * Run `work()` once nobody holds or shares `key`, holding it alone. → what it returns.
 * `signal`: gives the waiting up, with its reason. Without Web Locks it runs at once.
 */
export async function whenLockFree(key, work = () => {}, { signal } = {}) {
  const locks = lockManager()
  return locks ? locks.request(PREFIX + key, { signal }, () => work()) : work()
}
