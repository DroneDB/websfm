// Which processor matches the pairs of a run: how many each one matched, and what is said when
// the run leaves the GPU (stores/leftGpu.js), for every matcher. Brute force leaves it by its
// router (gpuMatchRun.js), LightGlue in its worker (core/features/lightglue.js); FlexGlue has
// no way on the processor, so its pairs fail, which is said once.

import { backendName, madeText } from '../../core/leftGpu.js'
import { msg } from '../../core/i18n/msg.js'
import { render } from '../../core/i18n/index.js'
import { showToast } from '../../composables/useToasts.js'
import { createGpuLeave, NOTICE_MS } from '../leftGpu.js'

// FlexGlue's pairs that fail one after another before the GPU is taken for gone.
const FAILED_IN_A_ROW = 3

/**
 * @param {object} o
 * @param {'bruteforce'|'lightglue'|'flexglue'} o.matcher
 * @param {(text, level, source, opts?) => void} o.log
 * @param {(uuidA, uuidB) => string} o.pairId
 * @param {{ gpu: number, cpu: number }} [o.before]  the pairs matched before the run was
 *   continued, by its journal
 * @param {() => number} o.inFlight  the pairs matched side by side
 * @param {() => boolean} o.stopping  the run was cancelled: a pair cut off is no failure
 */
export function createMatchProcessors({ matcher, log, pairId, before = null, inFlight, stopping, now }) {
  const made = { gpu: before?.gpu ?? 0, cpu: before?.cpu ?? 0 }
  const earlier = { ...made }
  const leaving = createGpuLeave({ step: 'match', source: 'Matching', log, enough: inFlight, now })
  const by = new Map() // pair id → 'gpu' or 'cpu', of this part
  let failed = 0 // in a row
  let gone = false
  let left = false
  const leave = (cause) => {
    left = true
    leaving.leave(cause)
  }
  return {
    /** The pairs that each processor matched so far, with those before the run was continued;
     *  of this part only `listed` (pair ids), where the journal does not have them all yet. */
    made(listed = null) {
      if (!listed) return { ...made }
      const of = { ...earlier }
      for (const pid of listed) if (by.has(pid)) of[by.get(pid)]++
      return of
    },
    leave,
    back: leaving.back,
    units: leaving.units,
    /** A pair's end: `onCpu`, whether any of its matching ran there, `leftGpu`, whether the run
     *  left the GPU at it (pairMatch.js). */
    pair(entry) {
      const { status, onCpu, leftGpu } = entry
      // Taken off the entry, which stays in the store: a run continued in this tab reads it
      // again as one of the pairs that it keeps.
      delete entry.onCpu
      delete entry.leftGpu
      if (onCpu === undefined) return
      if (status === 'done') {
        const side = onCpu ? 'cpu' : 'gpu'
        made[side]++
        by.set(pairId(entry.idA, entry.idB), side)
        failed = 0
      } else if (!stopping()) failed++
      if (leftGpu) leave('gpu-failed')
      if (matcher !== 'flexglue' || gone || failed < FAILED_IN_A_ROW) return
      gone = true
      const [title, message] = [msg('leftGpu.flexglue.title'), msg('leftGpu.flexglue.message')]
      log(`${render(title)}. ${render(message)}`, 'warn', 'Matching', { fallback: true })
      showToast(title, { detail: message, kind: 'info', ms: NOTICE_MS })
    },
    /** The run's record of its backend (gpuMatchRun.js finish; null for a learned matcher), with
     *  the pairs of each processor; one continued on the other processor names both. */
    record(record) {
      if (!record) return { backend: backendName(made, left), made }
      const other = record.backend === 'gpu' ? earlier.cpu : record.backend === 'wasm' ? earlier.gpu : 0
      return { ...record, ...(other && { backend: backendName({ gpu: 1, cpu: 1 }) }), made }
    },
    /** The run's last word, a cancelled one's too. */
    close() {
      if (made.gpu + made.cpu) log(madeText(made, 'image pairs matched'), 'info', 'Matching')
    },
  }
}
