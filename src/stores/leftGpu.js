// A run that leaves the GPU says so at once, waits for no answer and goes on: the cause and
// the time that is left on the processor, from the speed that is known of it, or else, once
// more, from the first units it makes there (core/leftGpu.js). One that goes back to the GPU
// says that the same way.

import { backOnGpuNotice, leftGpuNotice } from '../core/leftGpu.js'
import { render } from '../core/i18n/index.js'
import { timeFor } from '../core/runTimes.js'
import { dismissToast, showToast } from '../composables/useToasts.js'

// How long a notice about the run's time or processor stays (ms): long enough to be read
// by someone who looks up from other work; the log keeps the text.
export const NOTICE_MS = 60_000

/**
 * @param {object} o
 * @param {'depth'|'match'|'texture'} o.step
 * @param {string} o.source  the log area
 * @param {object} [o.params]  the message's own fields (leftGpuNotice)
 * @param {(rate: number|null, left: number) => { seconds: number|null, atLeast: boolean }} [o.timeLeft]
 *   the time of the `left` units at `rate` a second, what the run measured there, or (null) at
 *   the speed known before it. Without it nothing is known before.
 * @param {(left: number) => { seconds: number|null, atLeast: boolean }} [o.backTimeLeft]  the
 *   time of the `left` units on the GPU the run is back on, by the speed known before. Without
 *   it the first units made there tell it.
 * @param {() => number} [o.enough]  the units made there that give the speed: those that are
 *   made side by side, as less says how long one takes, not how many there are in a second.
 *   Fewer where no more are left, so that the time comes while there is one to wait for
 */
export function createGpuLeave({
  step,
  source,
  log,
  params = {},
  timeLeft = (rate, left) => timeFor({ cpu: rate }, 'cpu', left),
  backTimeLeft,
  enough = () => 1,
  now = () => performance.now(),
}) {
  let cause = null // why the run is off the GPU
  // What is said of the processor the run is on since its last move: the notice with a time,
  // and where the time comes from. Null before any move.
  let move = null
  let said = false // the time
  let at = { done: 0, total: 0 }
  let from = null // where the units made there are counted from: { done, total, ms }
  let notice = null // on screen: a later one takes its place
  const say = (rate = null) => {
    const time = move.time(rate, at.total - at.done)
    said = time.seconds != null
    const { title, message } = move.notice(time)
    // `fallback`: listed by Report a problem (core/bugReport.js).
    log(`${render(title)}. ${render(message)}`, move.level, source, { fallback: true })
    dismissToast(notice)
    notice = showToast(title, { detail: message, kind: 'info', ms: NOTICE_MS })
  }
  const moved = (next) => {
    move = next
    from = null
    say()
  }
  const rate = (perSecond) => {
    if (move && !said && perSecond > 0) say(perSecond)
  }
  return {
    /** The GPU is left; told once until the run is back on it. `fields`: the message's own of
     *  this leave, beside `params`. */
    leave(why, fields = {}) {
      if (cause) return
      cause = why
      moved({
        level: 'warn',
        notice: (time) => leftGpuNotice({ step, cause: why, ...params, ...fields, ...time }),
        time: timeLeft,
      })
    },
    /** The run is on the GPU again: another leave is told again. */
    back() {
      cause = null
      move = null
      said = false
    },
    /** The same, and told: a run that waited on the processor is back on the GPU. Also
     *  where it did not leave it here, as in a pass of a run that waited before it. */
    returned() {
      cause = null
      moved({
        level: 'info',
        notice: (time) => backOnGpuNotice({ step, ...time }),
        time: (perSecond, left) =>
          backTimeLeft && !perSecond ? backTimeLeft(left) : timeFor({ cpu: perSecond }, 'cpu', left),
      })
    },
    /** The units a second that the run was measured to make on the processor. */
    rate,
    /** Where the run is, told all along. The speed after it left is that of the units after
     *  the first one told then: a leave is heard at the end of the unit that failed, which
     *  is told an instant later, or while others are half done. `timed`: the units that
     *  count for the speed, where those done hold some of the processor that was left. */
    units(done, total, timed = done) {
      at = { done, total }
      if (!move || said) return
      // Another pass counts anew.
      if (total !== from?.total || done < from.done) from = { ...at, timed, ms: now() }
      const ms = now() - from.ms,
        made = timed - from.timed
      if (total > done && made > 0 && made >= Math.min(enough(), total - from.done - 1) && ms > 0)
        rate((1000 * made) / ms)
    },
  }
}
