import {
  classifyStep as workerClassifyStep,
  POOL_SIZE,
  releaseIdleWorkers,
  throwIfCancelled,
} from '../../workers/computeClient.js'
import {
  classifyInTiles,
  planClassifyTiles,
  CLASSIFY_BYTES_PER_POINT,
  CLASSIFY_COPY_BYTES,
} from '../../core/products/classifyTiled.js'
import { classifiesAboveGround } from '../../core/products/groundFilter.js'
import { reserveFor } from '../memory.js'
import { bigArrayCaps, isSharedArray, sharedArrays } from '../../core/bigArray.js'
import { DEFAULT_BUDGET_BYTES } from '../../core/dense/memBudget.js'

// Classify Points of a large resident cloud, split over the pool
// (core/products/classifyTiled.js). One worker needs a copy of the cloud and several times
// its size beside it, which a big cloud does not leave room for: a copy past 2 GiB
// cannot be posted, and the tab's buffers together end at 16 GiB (core/bufferLimit.js).

// From here on one worker's arrays would pass this share of the memory budget, or this
// many bytes whatever the budget. The result is the same on both sides of it.
const ONE_WORKER_SHARE = 1 / 4
const ONE_WORKER_BYTES = 2 ** 31

export function splitsClassify(count, settings = {}) {
  const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
  // Without shared memory every worker would need its own copy of the cloud.
  return (
    bigArrayCaps().shared && count * CLASSIFY_BYTES_PER_POINT > Math.min(budget * ONE_WORKER_SHARE, ONE_WORKER_BYTES)
  )
}

// The positions and colours in shared memory: the cloud's own arrays where they are
// (a cloud past 2 GiB, or one read from storage), else one copy, for this run.
function sharedPoints({ count, pos, col }) {
  if (isSharedArray(pos) && (!col || isSharedArray(col))) return { count, pos, col }
  const [p, c] = sharedArrays(
    [
      [pos.constructor, 3 * count],
      [Uint8Array, col ? 3 * count : 0],
    ],
    { minBytes: 0 },
  )
  p.set(pos.subarray(0, 3 * count))
  if (col) c.set(col.subarray(0, 3 * count))
  return { count, pos: p, col: col ? c : null }
}

/** The classified cloud as a flat cloud: the source's own points, colours and normals,
 *  not copies (a cloud's arrays are replaced, never written), and the new classes. */
export const classifiedCloud = (source, classification, heightAboveGround) => ({
  count: source.count,
  pos: source.pos,
  col: source.col ?? null,
  nrm: source.nrm ?? null,
  attributes: { ...source.attributes, classification, heightAboveGround },
})

/** What a run reads of a cloud: its positions, and its colours for the classes above the
 *  ground. Nothing else of it is copied. */
export const classifyReads = ({ count, pos, col = null }, settings) => ({
  count,
  pos,
  col: classifiesAboveGround(settings.aboveGround) ? col : null,
})

/**
 * → the classified cloud (classifiedCloud), or undefined where one worker does it
 * (`settings.split === false`, a small cloud, no shared memory).
 */
export async function classifyOnPool(source, settings, { log, onProgress }) {
  if (source.attributes?.classification)
    log("Ground filter: replacing the cloud's existing classification", 'warn', 'Products')
  const reads = classifyReads(source, settings)
  const arrays = [reads.pos, reads.col].filter(Boolean)
  const bytesOf = (list) => list.reduce((n, a) => n + a.byteLength, 0)
  if (settings.split === false || !splitsClassify(source.count, settings)) {
    // The one worker is sent a copy of what is read, which takes the place of the largest.
    const beside = source.count * (CLASSIFY_BYTES_PER_POINT - CLASSIFY_COPY_BYTES)
    reserveFor({ step: 'classify', bytes: bytesOf(arrays) + beside })
    return undefined
  }
  // The run's copy of the points, where they are not shared already.
  const copyBytes = bytesOf(arrays.filter((a) => !isSharedArray(a)))
  const t0 = performance.now()
  // Fresh workers: idle ones keep their last run's garbage charged to the tab's buffers.
  releaseIdleWorkers()
  const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
  const plan = planClassifyTiles({ count: source.count, budgetBytes: budget, poolSize: POOL_SIZE, copyBytes })
  const { workers, tilePoints } = plan
  reserveFor({ step: 'classify', bytes: plan.bytes })
  // Plain settings: the frame and the cameras may be reactive, which a post refuses.
  const result = await classifyInTiles(sharedPoints(reads), JSON.parse(JSON.stringify(settings)), {
    workers,
    tilePoints,
    onLog: (m, l = 'info') => log(m, l, 'Products'),
    onProgress,
    run: (step, input, { onProgress: progress, ...at }) => {
      throwIfCancelled()
      return workerClassifyStep(
        { step, input },
        { ...at, onLog: (m, l, c) => log(m, l, c ?? 'Products'), onProgress: (f) => progress?.(f) },
      )
    },
  })
  releaseIdleWorkers()
  if (!result) throw new Error('no point lies inside the classified extent')
  throwIfCancelled()
  log(
    `Classify points: ${source.count.toLocaleString('en')} points in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
    'info',
    'Products',
  )
  return classifiedCloud(source, result.classes, result.heightAboveGround)
}
