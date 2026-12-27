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
import { DENSE_TUNING } from '../../core/tuning.js'

const spawnHelper = () =>
  new Worker(new URL('../depthHelper.worker.js', import.meta.url), { type: 'module', name: 'depth-helper' })

// One helper once its script has loaded, or null when it does not. `timeoutMs` is how long
// a job or the load may take before the helper counts as dead: a worker that ends itself
// tells nobody. `onFailure(reason)` is told when a loaded helper dies.
function startHelper(spawn, timeoutMs, onFailure) {
  return new Promise((resolve) => {
    let worker
    try {
      worker = spawn()
    } catch {
      return resolve(null)
    }
    const pending = new Map() // id → { resolve, reject, timer }
    let loaded = false
    const settle = (id) => {
      const entry = pending.get(id)
      if (!entry) return null
      pending.delete(id)
      clearTimeout(entry.timer)
      return entry
    }
    const fail = (reason) => {
      if (helper.dead) return
      helper.dead = true
      clearTimeout(loadTimer)
      worker.terminate()
      if (loaded) onFailure(reason)
      else resolve(null)
      for (const id of [...pending.keys()]) settle(id).reject(new Error(reason))
    }
    const helper = {
      pending,
      dead: false,
      post(id, op, job) {
        return new Promise((ok, no) => {
          const timer = setTimeout(() => fail(`no answer in ${timeoutMs / 1000} s`), timeoutMs)
          pending.set(id, { resolve: ok, reject: no, timer })
          worker.postMessage({ id, op, job })
        })
      },
      end() {
        for (const id of [...pending.keys()]) settle(id)
        worker.terminate()
      },
    }
    const loadTimer = setTimeout(() => fail('did not load'), timeoutMs)
    worker.onmessage = ({ data }) => {
      if (data.ready) {
        loaded = true
        clearTimeout(loadTimer)
        return resolve(helper)
      }
      const entry = settle(data.id)
      if (data.ok) entry?.resolve(data.result)
      else entry?.reject(new Error(data.error))
    }
    worker.onerror = (e) => {
      e.preventDefault?.()
      fail(e.message || 'the worker failed')
    }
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
      const done = run('finish', job, here)
      done.catch(() => {}) // awaited in turn, after the maps before it
      return () => done
    },
    // Ends the helpers; a job under way is dropped, its promise never answered.
    close() {
      for (const h of helpers) h.end()
    },
  }
}
