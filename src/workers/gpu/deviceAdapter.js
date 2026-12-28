// The one place that asks the browser for a WebGPU adapter, so the page, the compute
// workers and ONNX Runtime's backend choice go by the same rules. An adapter that renders
// in software (softwareAdapter.js) counts as no GPU. Reads nothing but `navigator.gpu`
// and the worker's name, so core/features/ort.js may import it.
//
// Kept: a browser without the API for good, and a software adapter until a run asks `again`.
// An empty answer is not: a first request can come back empty while the browser's GPU
// process starts.

import { isSoftwareRenderer } from './softwareAdapter.js'

// An empty answer is asked again after these pauses: three requests within 3 s.
const PAUSES_MS = [500, 1500]
// How long a request made after a lost device is waited for (device.js): as long as the
// pauses of those three requests together.
export const ANSWER_LIMIT_MS = PAUSES_MS.reduce((a, b) => a + b)
// Then "no adapter" stands this long, after which one request asks again.
export const RETRY_AFTER_MS = 30_000
// The mark in a worker's name by which the page says that it found no adapter.
const NO_ADAPTER = 'no-gpu-adapter'

// When the last asking ended empty, null if it did not. A worker told of the page's
// finding starts as if that was long ago: one request.
let missedAt = globalThis.name?.endsWith?.(NO_ADAPTER) ? -Infinity : null
let softwareOnly = false
let inFlight = null

/** What `answer` gives, or `late` where it has not within ANSWER_LIMIT_MS; it is not given
 *  up, and still comes to whoever holds `answer`. */
export function withinLimit(answer, late) {
  let timer
  const limit = new Promise((resolve) => (timer = setTimeout(resolve, ANSWER_LIMIT_MS, late)))
  return Promise.race([answer, limit]).finally(() => clearTimeout(timer))
}

/** The name of a new worker: `name`, marked when this realm found no adapter. */
export const workerName = (name) => (missedAt === null ? name : `${name} ${NO_ADAPTER}`)

async function ask(now) {
  const pauses = missedAt === null ? PAUSES_MS : []
  let failure
  for (let i = 0; i <= pauses.length; i++) {
    if (i) await new Promise((done) => setTimeout(done, pauses[i - 1]))
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
      if (adapter) {
        missedAt = null
        softwareOnly = isSoftwareRenderer(adapter)
        return adapter
      }
    } catch (err) {
      failure = err
    }
  }
  if (failure) console.warn?.('WebGPU adapter request failed', failure)
  missedAt = now()
  return null
}

/**
 * A GPUAdapter, or null where there is no GPU to compute on. Calls made while one is being
 * asked for share its answer; an adapter gives one device only, so a caller that wants a
 * device must be the only one of its realm to (device.js).
 *
 * @param {object} [options]
 * @param {boolean} [options.allowSoftware]  take a software adapter too, for a check that
 *        runs a kernel on one; never from a stored setting
 * @param {boolean} [options.again]  ask now, once, whatever was found before: a run that lost
 *        its device waits for the browser to give one again
 * @param {() => number} [options.now]
 */
export async function requestGpuAdapter({ allowSoftware = false, again = false, now = Date.now } = {}) {
  if (!globalThis.navigator?.gpu || (softwareOnly && !allowSoftware && !again)) return null
  // As where the page said that it found none: one request, with no pauses.
  if (again) missedAt = -Infinity
  if (missedAt !== null && now() - missedAt < RETRY_AFTER_MS) return null
  // One made `again` is a request of its own, which its caller holds (device.js): one that is
  // never answered is shared with nobody.
  const asking = again ? ask(now) : (inFlight ??= ask(now).finally(() => (inFlight = null)))
  const adapter = await asking
  return adapter && (allowSoftware || !isSoftwareRenderer(adapter)) ? adapter : null
}
