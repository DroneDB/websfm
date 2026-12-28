// Which processor matches the pairs of a run: how many each one matched, and what is said when
// the run leaves the GPU or goes back to it (stores/leftGpu.js), for every matcher. Brute
// force leaves it by its router (gpuMatchRun.js), LightGlue in its worker
// (core/features/lightglue.js); FlexGlue has no way on the processor, so its pairs fail, which
// is said once.
//
// The processor of a pair is on its entry, with the result it is of: `onCpu`, whether any of
// its matching ran there. So a pair that is matched again, keeps its first result or is removed
// is counted as it is in the end. Entries of another run have none here (keepSide).

import { backendName, madeText } from '../../core/leftGpu.js'
import { msg } from '../../core/i18n/msg.js'
import { render } from '../../core/i18n/index.js'
import { showToast } from '../../composables/useToasts.js'
import { createGpuLeave, NOTICE_MS } from '../leftGpu.js'
import { decisionText } from '../stepDecision.js'

// FlexGlue's pairs that the GPU fails with one after another before it is taken for gone.
const FAILED_IN_A_ROW = 3

// A pair's processor in the run's journal, which has a letter for each pair in their order.
const GPU = 'g',
  CPU = 'c',
  NONE = '-'
export const sidesOf = (entries) => entries.map((e) => (e?.onCpu === undefined ? NONE : e.onCpu ? CPU : GPU)).join('')
/** The processor of a pair that a run keeps: by its journal, or none (no `letter`). */
export const keepSide = (entry, letter) => void (entry.onCpu = { [GPU]: false, [CPU]: true }[letter])

/**
 * @param {object} o
 * @param {'bruteforce'|'lightglue'|'flexglue'} o.matcher
 * @param {(text, level, source, opts?) => void} o.log
 * @param {() => (object|null)[]} o.results  the entries of the pairs with an outcome of this
 *   run, those from before it was continued too
 * @param {string} [o.before]  sidesOf the pairs matched before the run was continued
 * @param {() => number} o.inFlight  the pairs that the CPU matches side by side
 * @param {() => boolean} o.stopping  the run was cancelled: a pair cut off is no failure, and
 *   nothing goes on that a time is left for
 * @param {() => object|null} [o.decision]  how the processor was chosen (stores/stepDecision.js
 *   decisionText), for brute force
 */
export function createMatchProcessors({ matcher, log, results, before = '', inFlight, stopping, now, decision }) {
  const earlier = { gpu: before.includes(GPU), cpu: before.includes(CPU) }
  const leaving = createGpuLeave({ step: 'match', source: 'Matching', log, enough: inFlight, now })
  let failed = 0 // in a row
  let gone = false
  let left = false
  let onCpu = 0 // pairs that ended having run on the CPU
  /** `returns`: the run goes back once the browser gives a GPU again. */
  const leave = (cause, returns = false) => {
    left = true
    if (!stopping()) leaving.leave(cause, { returns })
  }
  /** A continued run did not get the GPU (gpuMatchRun.js): said where it was on it before. */
  const refused = (cause) => {
    if (earlier.gpu && !stopping()) leaving.leave(cause)
  }
  const made = () => {
    const of = { gpu: 0, cpu: 0 }
    for (const entry of results()) if (entry?.onCpu !== undefined) of[entry.onCpu ? 'cpu' : 'gpu']++
    return of
  }
  return {
    leave,
    refused,
    /** The run is on the GPU again: its record does not say that it left it. */
    back() {
      left = false
      if (!stopping()) leaving.returned()
    },
    units(done, total) {
      // Off the GPU the speed is that of the CPU's pairs: those that the GPU had answered
      // already end quickly after the move and say nothing of it.
      if (!stopping()) leaving.units(done, total, left ? onCpu : done)
    },
    /** A pair's end: `leftGpu`, whether the run left the GPU at it, `noGpu`, why LightGlue
     *  began without it, `gpuFailed`, whether it failed by the GPU (pairMatch.js). */
    pair(entry) {
      const { status, leftGpu, noGpu, gpuFailed } = entry
      if (entry.onCpu) onCpu++
      // Told once: the entry stays in the store.
      delete entry.leftGpu
      delete entry.noGpu
      if (status === 'done') failed = 0
      else if (gpuFailed && !stopping()) failed++
      if (leftGpu) leave('gpu-failed')
      if (noGpu) refused(noGpu)
      if (matcher !== 'flexglue' || gone || failed < FAILED_IN_A_ROW) return
      gone = true
      const [title, message] = [msg('leftGpu.flexglue.title'), msg('leftGpu.flexglue.message')]
      log(`${render(title)}. ${render(message)}`, 'warn', 'Matching', { fallback: true })
      showToast(title, { detail: message, kind: 'info', ms: NOTICE_MS })
    },
    /** The run's record of its backend (gpuMatchRun.js finish; null for a learned matcher), with
     *  the pairs of each processor; one continued on the other processor names both. */
    record(record) {
      if (!record) return { backend: backendName(made(), left), made: made() }
      const of = made()
      // (A run that the speeds moved to the CPU, or one continued there, names both.)
      const other =
        record.backend === 'gpu' ? earlier.cpu || of.cpu > 0 : record.backend === 'wasm' ? earlier.gpu : false
      return { ...record, ...(other && { backend: backendName({ gpu: 1, cpu: 1 }) }), made: of }
    },
    /** The run's last word, a cancelled one's too. */
    close() {
      const of = made()
      const how = decision?.()
      if (of.gpu + of.cpu)
        log(
          [madeText(of, 'image pairs matched'), how && decisionText(how)].filter(Boolean).join('; '),
          'info',
          'Matching',
        )
    },
  }
}
