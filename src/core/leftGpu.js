// What a step says when it leaves the GPU while it runs (why, how it goes on on the processor
// and how long that takes) and when it goes back to it. The words are in
// i18n/<lang>/leftGpu.js, one message a step; when they are said is stores/leftGpu.js. Pure.

import { scoped } from './i18n/msg.js'
import { timeText } from './runTimes.js'

const L = scoped('leftGpu')

/**
 * @param {object} o
 * @param {'depth'|'match'|'texture'} o.step
 * @param {string} o.cause  'gpu-failed' (an error) | 'gpu-errors' (several in a row) |
 *   'device-lost' | 'gpu-check' (its results differ) | 'shader' | 'too-small' | 'no-adapter' |
 *   'cpu-faster' (no fault: the processor was measured to be faster, matching only)
 * @param {number|null} o.seconds  what is left; null: not known until the first units there
 * @param {boolean} [o.atLeast]  `seconds` is a lower bound
 * @param {boolean} [o.returns]  the run goes back to the GPU once the browser gives one
 * @returns {{ title, message }} the other fields are the message's own (depth: `method`; texture:
 *   `again` 'yes' where it starts again from the first photo)
 */
export const leftGpuNotice = ({ step, cause, seconds, atLeast = false, returns = false, ...params }) => ({
  title: L(`${step}.title`),
  message: L(`${step}.message`, {
    ...params,
    cause: L(`cause.${cause}`),
    // Then a continued run starts on the processor too.
    faster: cause === 'cpu-faster' ? 'yes' : 'no',
    returns: returns ? 'yes' : 'no',
    ...timeFields(seconds, atLeast),
  }),
})

/** The same for a run of matching or depth maps that is on the GPU again. */
export const backOnGpuNotice = ({ step, seconds, atLeast = false }) => ({
  title: L(`${step}.backTitle`),
  message: L(`${step}.back`, timeFields(seconds, atLeast)),
})

const timeFields = (seconds, atLeast) => ({
  known: seconds == null ? 'no' : 'yes',
  time: timeText({ seconds, atLeast }),
})

/** What a run's record names as its backend: `made` = { gpu, cpu }, the units that each
 *  processor computed; `fallbacks`: whether the GPU failed on one. */
export function backendName(made, fallbacks = 0) {
  if (!made.gpu || !made.cpu) return made.gpu ? 'gpu' : 'wasm'
  return fallbacks ? 'gpu→wasm' : 'gpu+wasm'
}

/** The same for a log line: "6 maps computed on the GPU, 4 on the CPU". */
export const madeText = ({ gpu, cpu }, units) =>
  `${gpu.toLocaleString('en')} ${units} on the GPU, ${cpu.toLocaleString('en')} on the CPU`
