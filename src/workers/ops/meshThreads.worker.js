// The two kinds of worker of a threaded mesh solve (meshThreads.js): the solver, which runs
// the staged solve and starts one worker for each thread of its pool, and those threads. All
// share one module and its memory, and the solve's `lock`, which each holds from
// before it has that memory until it ends: free, it says that the heap is let go of.
// A worker that is blocked in a wait ends only by force, seconds later: so the pool ends with
// the solve, and each worker closes itself once it has nothing left to do.

import { shareLockForLife } from '../../utils/heldLock.js'
import { stagedPoisson } from './meshSolve.js'

const why = (wasm, err) => {
  let panic = ''
  try {
    panic = wasm.last_panic()
  } catch {
    /* a trapped instance may answer nothing more */
  }
  return `${err?.message ?? err}${panic ? ` (${panic})` : ''}`
}

// Tells the caller, past the solver, that a thread failed.
const threadFailed = (failures, why, memory) =>
  new BroadcastChannel(failures).postMessage({ why, heapBytes: memory.buffer.byteLength })

// A thread of the pool: runs until the pool ends, or a trap. Its caller hears of a trap,
// and of a start that fails, from the channel `failures`: the solver waits for the thread and reads
// nothing.
async function runThread({ module, memory, failures }) {
  const wasm = await import('../../wasm/mesh-mt/mesh.js')
  await wasm.default({ module_or_path: module, memory })
  self.postMessage({ started: true })
  try {
    wasm.pool_thread()
    self.close()
  } catch (err) {
    threadFailed(failures, why(wasm, err), memory)
  }
}

const startThread = (lock, init) =>
  new Promise((resolve, reject) => {
    const thread = new Worker(new URL('./meshThreads.worker.js', import.meta.url), { type: 'module' })
    thread.onmessage = ({ data }) => (data.held ? thread.postMessage({ thread: init }) : resolve(thread))
    thread.onerror = (e) => {
      e.preventDefault()
      reject(new Error(e.message || 'the worker of a thread failed'))
    }
    thread.postMessage({ hold: lock })
  })

async function solve({ args, threads, lock, failures }) {
  await shareLockForLife(lock)
  self.postMessage({ held: true })
  const wasm = await import('../../wasm/mesh-mt/mesh.js')
  const module = await WebAssembly.compileStreaming(fetch(new URL('../../wasm/mesh-mt/mesh_bg.wasm', import.meta.url)))
  const { memory } = await wasm.default({ module_or_path: module })
  try {
    // Kept referenced: Firefox collects a worker that shares memory and is not.
    self.threads = await Promise.all(
      Array.from({ length: threads }, () => startThread(lock, { module, memory, failures })),
    )
    // Returns once each of them runs a thread of the pool.
    wasm.pool_new(threads)
    self.postMessage({ started: true })
    const solved = stagedPoisson((ev, evArgs) => self.postMessage({ ev, args: evArgs }), wasm)(args)
    // Before the answer, so that a panic in it is told like any other.
    wasm.pool_end()
    self.postMessage({ solved, heapBytes: memory.buffer.byteLength }, [solved.bytes.buffer, solved.stats.buffer])
    self.close()
  } catch (err) {
    self.postMessage({ error: why(wasm, err), heapBytes: memory.buffer.byteLength })
  }
}

self.onmessage = async ({ data }) => {
  if (data.hold) {
    await shareLockForLife(data.hold)
    return self.postMessage({ held: true })
  }
  if (data.thread)
    return runThread(data.thread).catch((err) =>
      threadFailed(data.thread.failures, String(err?.message ?? err), data.thread.memory),
    )
  return solve(data.solve).catch((err) => self.postMessage({ error: String(err?.message ?? err) }))
}
