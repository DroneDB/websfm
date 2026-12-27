// Where the CPU work of a depth run happens. On the GPU the thread that feeds it must not
// decode, warp or filter: between two bands of a pass the GPU waits for it. So a GPU run
// gives each photo's preparation (depthRasters.js prepareRaster), each map's planar prior
// (planarPrior.js) and its finishing (depthMapFinish.js), and the decoding of a first-pass
// map's normals (octNormals.js), to helper workers (depthHelper.worker.js); without them
// (the CPU path, tiles, wasm planes, a runtime without nested workers) the same jobs run
// here.

import { prepareRaster } from './depthRasters.js'
import { finishDepthMapJob } from './depthMapFinish.js'
import { transferList } from '../../core/bigArray.js'
import { packedPlanarPrior } from '../../core/dense/planarPrior.js'
import { asFloatNormals } from '../../core/dense/octNormals.js'

const spawnHelper = () =>
  new Worker(new URL('../depthHelper.worker.js', import.meta.url), { type: 'module', name: 'depth-helper' })

// One helper once its script has loaded (a job posted before that would be lost, with its
// buffers, where it does not load), or null.
function startHelper(spawn) {
  return new Promise((resolve) => {
    let worker
    try {
      worker = spawn()
    } catch {
      return resolve(null)
    }
    const pending = new Map() // id → { resolve, reject }
    const helper = {
      pending,
      dead: null,
      post(id, op, job, transfer) {
        return new Promise((ok, fail) => {
          pending.set(id, { resolve: ok, reject: fail })
          worker.postMessage({ id, op, job }, transfer)
        })
      },
      end() {
        worker.terminate()
      },
    }
    worker.onmessage = ({ data }) => {
      if (data.ready) return resolve(helper)
      const entry = pending.get(data.id)
      if (!entry) return
      pending.delete(data.id)
      if (data.ok) entry.resolve(data.result)
      else entry.reject(new Error(data.error))
    }
    worker.onerror = (e) => {
      e.preventDefault?.()
      helper.dead = new Error(`a depth helper worker failed: ${e.message || 'no message'}`)
      for (const entry of pending.values()) entry.reject(helper.dead)
      pending.clear()
      worker.terminate()
      resolve(null)
    }
  })
}

// `count` helpers (0: none) for one run; `rasterize` decodes where there is none.
// → { count, prepare(job), prior(dm, K, opts), normals(plane), finish(job, pause),
// close() }. `finish` returns a function to await for the result: with a helper the job is
// already under way, without one it starts at that call, so that the caller keeps its maps
// in turn. `job.dm`'s planes and `plane` are handed to the helper and are no longer the
// caller's.
export async function createDepthHelpers({ rasterize, count = 0, spawn = spawnHelper }) {
  const able = typeof Worker !== 'undefined' || spawn !== spawnHelper
  const helpers = able
    ? (await Promise.all(Array.from({ length: count }, () => startHelper(spawn)))).filter(Boolean)
    : []
  let next = 0
  // The helper with the fewest jobs, or null when none is left.
  const free = () => helpers.filter((h) => !h.dead).sort((a, b) => a.pending.size - b.pending.size)[0] ?? null
  return {
    count: helpers.length,
    prepare(job) {
      const h = free()
      return h ? h.post(++next, 'prepare', job, []) : prepareRaster(rasterize, job)
    },
    prior(dm, K, opts) {
      const h = free()
      return h ? h.post(++next, 'prior', { dm, K, opts }, []) : Promise.resolve(packedPlanarPrior(dm, K, opts))
    },
    normals(plane) {
      const h = free()
      if (!h) return Promise.resolve(asFloatNormals(plane))
      return h.post(++next, 'normals', plane, transferList([plane]))
    },
    finish(job, pause) {
      const h = free()
      if (!h) return () => finishDepthMapJob(job, pause)
      const { depth, cost, normals } = job.dm
      const done = h.post(++next, 'finish', job, transferList([depth, cost, normals]))
      done.catch(() => {}) // awaited in turn, after the maps before it
      return () => done
    },
    close() {
      for (const h of helpers) h.end()
    },
  }
}
