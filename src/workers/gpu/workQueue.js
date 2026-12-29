// How much work a GPU is given ahead, and in what pieces, by the speed its answers show: at
// most what it does in LIMIT_MS, in pieces of PIECE_MS. Both protect the computer, not only the
// results. Linux's i915 driver cancels what has not finished 20 s after it was queued
// (DRM_I915_REQUEST_TIMEOUT) and tells neither the page nor the browser; what it cancels while
// it runs, or a piece that does not give way in time to another program, makes it reset the
// GPU, and a reset can fail and take the whole computer with it. A slow integrated GPU that was
// given 32 pairs at once came to all of that. Windows resets a GPU after about 2 s of one piece.
// Pure: the work and the clock are given.
//
// Work is counted in any unit that takes about the same time each (multiply-adds). Until the
// first answer the speed is unknown: one call runs, by itself. From then on no more is given
// than four times what was once answered, so that a speed read too high cannot flood the GPU.
//
// `careful`: a GPU that was lost, or left work out, on this computer. It gets one piece at a
// time, half as long, and nothing waits behind it.

/** The most work that waits on the GPU, in time: a quarter of the shortest limit known, as
 *  the speed may fall (heat, another program) after it was measured. */
export const LIMIT_MS = 5000
// One piece: well below the 640 ms after which i915 resets a GPU that does not give way.
const PIECE_MS = 200
// How much of the past counts beside what came last.
const WINDOW_MS = 5000
const GROWTH = 4
// Answers this close together are one: a browser hands several over at once.
const BUNCH_MS = 1

export function createWorkQueue({ limitMs = LIMIT_MS, careful = false, now = () => performance.now() } = {}) {
  let queued = 0 // the units on the GPU
  let calls = 0 // the calls they belong to
  let alone = false // one of them has the GPU for itself
  let units = 0, // the units answered in the window, and the time the GPU took for them
    ms = 0
  let tried = 0 // the most units that were on the GPU at once and answered
  let since = 0 // when the GPU began what it has not answered
  const waiting = [] // the calls that may not submit yet, in the order they came

  /** Units a millisecond, or null while nothing was answered. */
  const speed = () => (ms > 0 ? units / ms : null)
  /** The most units that may be on the GPU; 0: unknown. */
  const most = () => (careful ? 0 : Math.min((speed() ?? 0) * limitMs, GROWTH * tried))

  // The GPU answered `done` units after what it had answered before.
  function learn(done) {
    const at = now()
    const took = at - since
    // The past is shortened before a new time is added, never within a bunch: its first answer
    // brings the time of them all.
    if (took > BUNCH_MS && ms > WINDOW_MS) {
      units *= WINDOW_MS / ms
      ms = WINDOW_MS
    }
    units += done
    ms += Math.max(took, 0.1) // a clock too coarse to see it: its smallest step
    since = at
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
      call.depth = queued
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
      if (answered) {
        learn(call.units - call.learned)
        tried = Math.max(tried, call.depth)
      }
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
    /** The units of one piece, `first` while the speed is unknown. */
    piece: (first) => (speed() ? speed() * PIECE_MS : first) / (careful ? 2 : 1),
    /** The GPU left work out: from here on it is treated with care. */
    beCareful() {
      careful = true
    },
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
      tried = Math.max(tried, out)
      call.learned += out
      out = 0
    }
  }
}
