// A helper of a GPU depth run (ops/depthHelpers.js): the CPU work of a map that does not
// have to be on the thread that feeds the GPU. It holds nothing between jobs.
//   in:  { id, op: 'prepare' | 'prior' | 'normals' | 'finish', job }
//   out: { ready: true }, then { id, ok: true, result } | { id, ok: false, error }
// It shares a lock under its name from before it is ready until it ends.

import { rasterize } from './rasterize.js'
import { transferList } from '../core/bigArray.js'
import { prepareRaster } from './ops/depthRasters.js'
import { finishDepthMapJob } from './ops/depthMapFinish.js'
import { packedPlanarPrior } from '../core/dense/planarPrior.js'
import { asFloatNormals } from '../core/dense/octNormals.js'
import { shareLockForLife } from '../utils/heldLock.js'

const jobs = {
  async prepare(job) {
    const result = await prepareRaster(rasterize, job)
    const { r, mask, gray } = result
    return { result, transfer: transferList([r.data, r.channel, mask, gray]) }
  },
  async prior({ dm, K, opts }) {
    const result = packedPlanarPrior(dm, K, opts)
    return { result, transfer: transferList([result.prior]) }
  },
  async normals(job) {
    const result = asFloatNormals(job)
    return { result, transfer: transferList([result]) }
  },
  async finish(job) {
    const result = await finishDepthMapJob(job)
    return { result, transfer: result.planes }
  },
}

self.onmessage = async (e) => {
  const { id, op, job } = e.data
  try {
    const { result, transfer } = await jobs[op](job)
    self.postMessage({ id, ok: true, result }, transfer)
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message ?? String(err) })
  }
}

const ready = () => self.postMessage({ ready: true })
shareLockForLife(self.name).then(ready, ready) // without the lock an end goes unseen longer
