// The threaded build of the 32-bit solver (src/wasm/mesh-mt): the same mesh, byte for byte,
// on the threads of a pool that share the module's memory. It solves in a worker of its own,
// each thread in a worker below that one (meshThreads.worker.js), and all of them end with
// the solve.
//
// A solver waits for its threads without any way out: one that traps (a panic, no memory
// left), or that never starts, would leave it waiting for ever. So the caller stays free,
// hears of a trapped thread from the thread's own worker, gives the pool a time to start,
// and ends the workers on either.

const MAX_THREADS = 8
/** What the threads' stacks and scratch take beside the heap of a solve. */
export const THREADS_BYTES = 256 * 2 ** 20
/** The most a pool may take to start: well above the seconds it takes on a loaded computer. */
export const START_MS = 30_000
/** What a caller that goes on itself gives a stopped solver to end. Chrome ends a worker that
 *  is blocked in a wait only from its parent's event loop, 2 s after it was told to. */
export const END_MS = 3_000

/** The threads a solve can have here, 0 where it cannot have them: they need shared memory,
 *  so a cross-origin isolated page, and workers that can start workers. */
export function threadCount() {
  const threads = Math.min(MAX_THREADS, (globalThis.navigator?.hardwareConcurrency ?? 1) - 1)
  const shared = typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true
  return shared && typeof Worker === 'function' && threads >= 2 ? threads : 0
}

const spawn = () => new Worker(new URL('./meshThreads.worker.js', import.meta.url), { type: 'module' })

/**
 * One solve on `threads` threads. `args`: what the staged solve takes (meshSolve.js);
 * `emit`: its progress. → { bytes, stats, heapBytes }; rejects where the pool did not start,
 * a thread or the solver stopped, with the reason. `heapBytes`, on the error too where it is
 * known: what the module's memory took, which no other worker sees.
 */
export function solveOnThreads(args, { threads, emit, startMs = START_MS, makeWorker = spawn }) {
  return new Promise((resolve, reject) => {
    const failures = `mesh-threads-${crypto.randomUUID()}`
    const threadFailed = new BroadcastChannel(failures)
    const solver = makeWorker()
    let started = null
    const end = (settle, value) => {
      clearTimeout(started)
      threadFailed.close()
      solver.terminate()
      settle(value)
    }
    const fail = (why, heapBytes = 0) => end(reject, Object.assign(new Error(why), { heapBytes }))
    started = setTimeout(() => fail(`its threads did not start within ${startMs / 1000} s`), startMs)
    threadFailed.onmessage = ({ data }) => fail(`a thread of it stopped: ${data.why}`, data.heapBytes)
    solver.onerror = (e) => {
      // Handled here: it must not count as a failure of this worker.
      e.preventDefault?.()
      fail(e.message || 'its worker failed')
    }
    solver.onmessage = ({ data }) => {
      if (data.started) clearTimeout(started)
      else if (data.ev) emit(data.ev, data.args)
      else if (data.error) fail(data.error, data.heapBytes)
      else end(resolve, { ...data.solved, heapBytes: data.heapBytes })
    }
    solver.postMessage({ solve: { args, threads, failures } })
  })
}
