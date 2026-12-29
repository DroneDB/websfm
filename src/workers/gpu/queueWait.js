// The browser's fixed wait for finished GPU work: Chrome answers in a fraction of a
// millisecond, Firefox on its 100 ms timer, however short the work was. Counted as work, it
// makes a short piece look slow, the next one shorter, and so on. Worker-only.

import { DENSE_TUNING } from '../../core/tuning.js'

const waits = new WeakMap() // GPUDevice → Promise<{ measuredMs, waitMs }>

/** The wait of an idle queue now, in ms: the median of three, after what is still under way. */
export async function measureQueueWait(device) {
  await device.queue.onSubmittedWorkDone()
  const measured = []
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now()
    await device.queue.onSubmittedWorkDone()
    measured.push(performance.now() - t0)
  }
  return measured.sort((a, b) => a - b)[1]
}

/**
 * The wait of `device`, measured once.
 * @returns {Promise<{ measuredMs: number, waitMs: number }>} `waitMs`: what the timing of work
 *   allows for it, 0 where it is too short to count (DENSE_TUNING.gpuWaitMinMs)
 */
export function queueWait(device) {
  let wait = waits.get(device)
  if (!wait) {
    wait = measureQueueWait(device).then((measuredMs) => ({
      measuredMs,
      waitMs: measuredMs >= DENSE_TUNING.gpuWaitMinMs ? measuredMs : 0,
    }))
    wait.catch(() => waits.delete(device))
    waits.set(device, wait)
  }
  return wait
}

/** The GPU's own part of `elapsed` ms from a submit to an idle queue to its answer. At least a
 *  tenth of it, so that work lost in the wait's jitter cannot read as free. */
export const gpuTimeOf = (elapsed, waitMs) => Math.max(elapsed - waitMs, 0.1 * elapsed)
