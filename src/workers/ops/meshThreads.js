// The threaded build of the 32-bit solver (src/wasm/mesh-mt): the same mesh, byte for byte,
// on the threads of a pool that share the module's memory. It solves in a worker of its own,
// each thread in a worker below that one (meshThreads.worker.js), and all of them end with
// the solve.
//
// A solver waits for its threads without any way out: one that traps (a panic, no memory
// left), or that never starts, would leave it waiting for ever. So the caller stays free,
// hears of a trapped thread from the thread's own worker, gives the pool a time to start,
// and ends the workers on either. All of them share a lock from before they hold the
// module's memory until they end (utils/heldLock.js), so a solve that failed is told only
// once its workers are gone, and nothing that follows starts beside their heap.

import { hasLocks, whenLockFree, whileSharingLock } from '../../utils/heldLock.js'

const MAX_THREADS = 8
/** What the threads' stacks and scratch take beside the heap of a solve. */
export const THREADS_BYTES = 256 * 2 ** 20
/** The most a pool may take to start: well above the seconds it takes on a loaded computer. */
export const START_MS = 30_000
/** The most the workers of a failed solve may take to end, against a browser that never ends
 *  one: Chrome takes 4 s (2 s for the solver, then 2 s for its threads), Firefox some ms. */
export const END_LIMIT_MS = 30_000

/** The threads a solve can have here, 0 where it cannot have them: they need shared memory,
 *  so a cross-origin isolated page, workers that can start workers, and Web Locks, which
 *  tell when a solve that failed has ended. */
export function threadCount() {
  const threads = Math.min(MAX_THREADS, (globalThis.navigator?.hardwareConcurrency ?? 1) - 1)
  const shared = typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true
  return shared && typeof Worker === 'function' && hasLocks() && threads >= 2 ? threads : 0
}

const spawn = () => new Worker(new URL('./meshThreads.worker.js', import.meta.url), { type: 'module' })

/**
 * One solve on `threads` threads. `args`: what the staged solve takes (meshSolve.js);
 * `emit`: its progress; `lock`: the name of the lock its workers share, one for all solves of
 * a tab (computeClient.js). → { bytes, stats, heapBytes }; rejects where the pool did not
 * start, a thread or the solver stopped, with the reason, once its workers have ended.
 * `heapBytes`, on the error too where it is known: what the module's memory took, which no
 * other worker sees. `standing` on the error: they had not ended after END_LIMIT_MS, and hold
 * it still. After a solve that succeeded they still end: the page waits for the lock before
 * its next step.
 */
export async function solveOnThreads(args, { threads, emit, lock, startMs = START_MS, makeWorker = spawn }) {
  // Shared here until the solver shares it: at no moment is there a solver and a free lock.
  let solverHolds
  await new Promise((held) =>
    whileSharingLock(lock, () => {
      held()
      return new Promise((release) => (solverHolds = release))
    }),
  )
  return new Promise((resolve, reject) => {
    const failures = `mesh-threads-${crypto.randomUUID()}`
    const threadFailed = new BroadcastChannel(failures)
    const solver = makeWorker()
    let started = null
    const end = () => {
      clearTimeout(started)
      threadFailed.close()
      solver.onmessage = solver.onerror = null
      solver.terminate()
      solverHolds()
    }
    const fail = async (why, heapBytes = 0) => {
      end()
      const standing = await whenLockFree(lock, () => false, { signal: AbortSignal.timeout(END_LIMIT_MS) }).catch(
        () => true,
      )
      const more = standing ? `; its workers did not end within ${END_LIMIT_MS / 1000} s` : ''
      reject(Object.assign(new Error(why + more), { heapBytes, standing }))
    }
    started = setTimeout(() => fail(`its threads did not start within ${startMs / 1000} s`), startMs)
    threadFailed.onmessage = ({ data }) => fail(`a thread of it stopped: ${data.why}`, data.heapBytes)
    solver.onerror = (e) => {
      // Handled here: it must not count as a failure of this worker.
      e.preventDefault?.()
      fail(e.message || 'its worker failed')
    }
    solver.onmessage = ({ data }) => {
      if (data.held) solverHolds()
      else if (data.started) clearTimeout(started)
      else if (data.ev) emit(data.ev, data.args)
      else if (data.error) fail(data.error, data.heapBytes)
      else {
        end()
        resolve({ ...data.solved, heapBytes: data.heapBytes })
      }
    }
    solver.postMessage({ solve: { args, threads, lock, failures } })
  })
}
