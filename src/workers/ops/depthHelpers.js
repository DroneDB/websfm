// Where the CPU work of a depth run happens. On the GPU the thread that feeds it must not
// decode, warp or filter: between two bands of a pass the GPU waits for it. So a GPU run
// gives each photo's preparation (depthRasters.js prepareRaster), each map's planar prior
// (planarPrior.js) and its finishing (depthMapFinish.js), and the decoding of a first-pass
// map's normals (octNormals.js), to helper workers (depthHelper.worker.js); without them
// (the CPU path, tiles, wasm planes, a runtime without nested workers), or when a helper
// fails, the same jobs run here: a helper gets copies, never a buffer of the run.

import { prepareRaster } from './depthRasters.js'
import { finishDepthMapJob } from './depthMapFinish.js'
import { packedPlanarPrior } from '../../core/dense/planarPrior.js'
import { asFloatNormals } from '../../core/dense/octNormals.js'
import { postedAlone } from '../../core/bigArray.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { hasLocks, whenLockFree } from '../../utils/heldLock.js'

const spawnHelper = (name) => new Worker(new URL('../depthHelper.worker.js', import.meta.url), { type: 'module', name })

// A finishing job as it is posted: a kept photo's planes are parts of a large memory
// (core/dense/keptPlanes.js).
const finishPosted = ({ of, ...job }) => ({
  ...job,
  of: {
    ...of,
    refMask: postedAlone(of.refMask),
    rRef: of.rRef.channel ? { ...of.rRef, channel: postedAlone(of.rRef.channel) } : of.rRef,
  },
})

// One helper once its script has loaded, or null when it does not. A worker that ends tells
// nobody by itself: each shares a lock under its name for as long as it lives
// (utils/heldLock.js), and the lock coming free says that it is gone. `onFailure(reason)` is
// told when a loaded helper dies.
// What is left is a helper that hangs: it counts as dead once it has been silent for
// `timeoutMs` while it has jobs (or while it loads), each message of it starting the wait
// again, so that a slow computer does not end a helper that works through its queue. The
// limit (DENSE_TUNING.depthHelperTimeoutMs, 120 s) is far above any job: the slowest one
// measured is the finishing of a map, 0.34 s for 1.1 megapixels on a loaded workstation, so
// about 5 s for the largest a helper gets (16 megapixels; larger ones run in tiles, without
// helpers), over twenty times less.
function startHelper(spawn, timeoutMs, onFailure) {
  return new Promise((resolve) => {
    const name = `depth-helper-${crypto.randomUUID()}`
    let worker
    try {
      worker = spawn(name)
    } catch {
      return resolve(null)
    }
    const pending = new Map() // id → { resolve, reject }
    let loaded = false,
      silence = null
    const listen = () => {
      clearTimeout(silence)
      silence = null
      if (!loaded || pending.size) silence = setTimeout(() => fail(`silent for ${timeoutMs / 1000} s`), timeoutMs)
    }
    const fail = (reason) => {
      if (helper.dead) return
      helper.dead = true
      clearTimeout(silence)
      worker.terminate()
      if (loaded) onFailure(reason)
      else resolve(null)
      for (const entry of pending.values()) entry.reject(new Error(reason))
      pending.clear()
    }
    const helper = {
      pending,
      dead: false,
      post(id, op, job) {
        return new Promise((ok, no) => {
          pending.set(id, { resolve: ok, reject: no })
          try {
            worker.postMessage({ id, op, job })
          } catch (err) {
            // A job that cannot be copied: its own failure, not the helper's.
            pending.delete(id)
            return no(err)
          }
          // Not started again by a new job: that would hide a helper that has died.
          if (!silence) listen()
        })
      },
      end() {
        helper.dead = true
        clearTimeout(silence)
        pending.clear()
        worker.terminate()
      },
    }
    listen()
    worker.onmessage = ({ data }) => {
      if (data.ready) {
        loaded = true
        listen()
        // Without Web Locks an end is seen by the limit alone.
        if (hasLocks()) whenLockFree(name, () => fail('it ended'))
        return resolve(helper)
      }
      const entry = pending.get(data.id)
      pending.delete(data.id)
      if (data.ok) entry?.resolve(data.result)
      else entry?.reject(new Error(data.error))
      listen()
    }
    worker.onerror = (e) => {
      e.preventDefault?.()
      fail(e.message || 'the worker failed')
    }
    worker.onmessageerror = () => fail('a message of it could not be read')
  })
}

// `count` helpers (0: none) for one run; `rasterize` decodes where there is none.
// → { count, prepare(job), prior(dm, K, opts), normals(plane), finish(job, pause),
// close() }. A job that a helper fails at, or dies with, is done here instead, and
// `onFailure(what)` is told. `finish` returns a function to await for the result: with a
// helper the job is already under way, without one it starts at that call, so that the
// caller keeps its maps in turn.
export async function createDepthHelpers({
  rasterize,
  count = 0,
  spawn = spawnHelper,
  timeoutMs = DENSE_TUNING.depthHelperTimeoutMs,
  onFailure = () => {},
}) {
  const able = typeof Worker !== 'undefined' || spawn !== spawnHelper
  const died = (reason) => onFailure(`a helper worker stopped (${reason})`)
  const helpers = able
    ? (await Promise.all(Array.from({ length: count }, () => startHelper(spawn, timeoutMs, died)))).filter(Boolean)
    : []
  if (able && helpers.length < count) onFailure(`${count - helpers.length} of ${count} helper workers did not load`)
  let next = 0
  // The helper with the fewest jobs, or null when none is left.
  const free = () => helpers.filter((h) => !h.dead).sort((a, b) => a.pending.size - b.pending.size)[0] ?? null
  // `op` in a helper, or `here()` without one and when the helper does not do it.
  const run = (op, job, here) => {
    const h = free()
    if (!h) return Promise.resolve().then(here)
    return h.post(++next, op, job).catch((err) => {
      onFailure(`${op} is done on the depth worker instead (${err.message})`)
      return here()
    })
  }
  return {
    count: helpers.length,
    prepare: (job) => run('prepare', job, () => prepareRaster(rasterize, job)),
    prior: (dm, K, opts) => run('prior', { dm, K, opts }, () => packedPlanarPrior(dm, K, opts)),
    normals: (plane) => run('normals', plane, () => asFloatNormals(plane)),
    finish(job, pause) {
      const here = () => finishDepthMapJob(job, pause)
      if (!free()) return here
      const done = run('finish', finishPosted(job), here)
      done.catch(() => {}) // awaited in turn, after the maps before it
      return () => done
    },
    // Ends the helpers; a job under way is dropped, its promise never answered.
    close() {
      for (const h of helpers) h.end()
    },
  }
}
