// How much work a GPU is given ahead: at most what it does in LIMIT_MS, by the speed its
// answers show. A driver may end work that waited too long, and neither the page nor the
// browser hears of it: Linux's i915 cancels what has not finished 20 s after it was queued
// (DRM_I915_REQUEST_TIMEOUT), and its results are then what the buffers held before. A
// slow GPU given 32 pairs at once reached that. Pure: the work and the clock are given.
//
// Work is counted in any unit that takes about the same time each (multiply-adds). Until the
// first answer the speed is unknown: one call runs, by itself.

/** The most work that waits on the GPU, in time: a quarter of the shortest limit known, as
 *  the speed may fall (heat, another program) after it was measured. */
export const LIMIT_MS = 5000
// How much of the past the speed is taken from.
const WINDOW_MS = 5000

export function createWorkQueue({ limitMs = LIMIT_MS, now = () => performance.now() } = {}) {
  let queued = 0 // the units on the GPU
  let calls = 0 // the calls they belong to
  let alone = false // one of them has the GPU for itself
  let units = 0, // the units answered in the window, and the time the GPU took for them
    ms = 0
  let since = 0 // when the GPU began what it has not answered
  const waiting = [] // the calls that may not submit yet, in the order they came

  /** Units a millisecond, or null while nothing was answered. */
  const speed = () => (ms > 0 ? units / ms : null)
  /** The most units that may be on the GPU; 0: unknown. */
  const most = () => (speed() ?? 0) * limitMs

  // The GPU answered `done` units after what it had answered before.
  function learn(done) {
    const at = now()
    units += done
    ms += Math.max(at - since, 0.1) // a clock too coarse to see it: its smallest step
    since = at
    if (ms > WINDOW_MS) {
      const share = WINDOW_MS / ms
      units *= share
      ms *= share
    }
  }

  const mayEnter = (call) => !calls || (!alone && !call.apart && queued + call.units <= most())
  function admit() {
    while (waiting.length && mayEnter(waiting[0])) {
      const call = waiting.shift()
      if (!calls) since = now()
      // More than may wait at once goes out in portions, with nothing beside it.
      alone = call.apart || call.units > most()
      calls++
      queued += call.units
      call.enter({ alone, portion: portionsOf(call), leave: leaveOnce(call) })
    }
  }
  function leaveOnce(call) {
    let left = false
    return (answered) => {
      if (left) return
      left = true
      calls--
      queued -= call.units
      if (answered) learn(call.units - call.learned)
      alone = false
      admit()
    }
  }

  return {
    /**
     * Ask to submit `work`. → a place, at once or (a Promise of it) once there is room:
     * { alone: nothing else is on the GPU and the work goes out in portions, portion (below),
     * leave(answered): the GPU is done with it, or never got it }. `apart`: with nothing else
     * on the GPU, before the calls that wait.
     */
    enter(work, { apart = false } = {}) {
      let place = null
      const call = { units: work, apart, learned: 0, enter: (given) => (place = given) }
      if (apart) waiting.unshift(call)
      else waiting.push(call)
      admit()
      return place ?? new Promise((enter) => (call.enter = enter))
    },
    speed,
  }

  // For a call that is alone: `portion(units, drained)` after a submit that another follows.
  // It waits (`drained()`) when what was submitted since the last wait may not grow.
  function portionsOf(call) {
    let out = 0
    return async (work, drained) => {
      out += work
      if (out < most()) return
      await drained()
      learn(out)
      call.learned += out
      out = 0
    }
  }
}
