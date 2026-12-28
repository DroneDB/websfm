// Run async work with a bounded number of operations in flight. File System
// Access calls are especially sensitive to an unbounded Promise.all: OPFS can
// tolerate it, while real folder-backed projects often serialize internally and
// pay extra contention/context-switch overhead. `mapper(item, index, lane)`: the lane, 0 to
// limit − 1, runs one operation at a time (a worker of the pool).
// When one fails no other is begun, and the first error is thrown only once those in
// flight have ended: a caller that is told of it can rely on nothing going on behind it
// (it lets a lock go, or starts the next step on the same files or workers).
export async function mapConcurrent(items, limit, mapper) {
  const list = Array.from(items || [])
  if (list.length === 0) return []
  const width = Math.max(1, Math.min(list.length, Math.floor(limit) || 1))
  const results = new Array(list.length)
  let next = 0
  let failure = null

  async function worker(lane) {
    while (!failure) {
      const index = next++
      if (index >= list.length) return
      try {
        results[index] = await mapper(list[index], index, lane)
      } catch (error) {
        failure ??= { error }
      }
    }
  }

  await Promise.all(Array.from({ length: width }, (_, lane) => worker(lane)))
  if (failure) throw failure.error
  return results
}

// `promise`, or the reason of `signal` once that is aborted, if it comes first: for a run that
// waits for work which is not its own, and so goes on after the run's Cancel.
export function untilAborted(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

// Give the browser one chance to paint before more synchronous work. A progress
// label set inside a long main-thread task is never drawn: the frame only renders
// once the task yields. rAF waits for the next frame, the timeout lets it present.
// A background tab never fires rAF, so a 100 ms cap keeps the load moving there;
// outside a browser (tests, workers without rAF) it is a plain macrotask.
export function yieldToPaint() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') {
      setTimeout(resolve, 0)
      return
    }
    const cap = setTimeout(resolve, 100)
    requestAnimationFrame(() =>
      setTimeout(() => {
        clearTimeout(cap)
        resolve()
      }, 0),
    )
  })
}
