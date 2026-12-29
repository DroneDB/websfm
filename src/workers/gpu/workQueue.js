// How much work a GPU is given ahead, and in what pieces, by the speed its answers show: at
// most what it does in LIMIT_MS, in pieces of PIECE_MS. Both protect the computer, not only the
// results. Linux's i915 driver cancels what has not finished 20 s after it was queued
// (DRM_I915_REQUEST_TIMEOUT) and tells neither the page nor the browser; what it cancels while
// it runs, or a piece that does not give way in time to another program, makes it reset the
// GPU, and a reset can fail and take the whole computer with it. A slow integrated GPU that was
// given 32 pairs at once came to all of that. Windows resets a GPU after about 2 s of one piece.
// The work and the clock are given: nothing here touches a device.
//
// Work is counted in any unit that takes about the same time each in one kernel (multiply-adds).
// Two kernels differ in that time, by how much depends on the GPU, so each (`kind`) has a speed
// of its own, and the calls of one wait until those of the other are answered: the time between
// two answers then belongs to one kernel. Until its first answer the speed is unknown: one call
// runs, by itself. From then on no more is given than four times what was once answered, so
// that a speed read too high cannot flood the GPU.
//
// `waitMs`: the browser's own wait for finished work (queueWait.js), which the answer of work
// that found the GPU idle took on top.
//
// `careful`: a GPU that was lost, or left work out, on this computer. It gets one piece at a
// time, half as long, and nothing waits behind it.

import { gpuTimeOf } from './queueWait.js'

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

export function createWorkQueue({
  limitMs = LIMIT_MS,
  careful = false,
  waitMs = 0,
  now = () => performance.now(),
} = {}) {
  let queued = 0 // the units on the GPU
  let calls = 0 // the calls they belong to
  let alone = false // one of them has the GPU for itself
  let kind = null // their kernel
  let since = 0, // when the GPU began what it has not answered
    idle = true // and whether it had nothing to do then
  // Of each kernel, `units`: those answered in the window, `ms`: the time the GPU took for them,
  // `tried`: the most that were on the GPU at once and answered.
  const kernels = new Map()
  const of = (name) => {
    if (!kernels.has(name)) kernels.set(name, { units: 0, ms: 0, tried: 0 })
    return kernels.get(name)
  }
  const waiting = [] // the calls that may not submit yet, in the order they came

  const speed = (name) => (of(name).ms > 0 ? of(name).units / of(name).ms : null)
  /** The most units that may be on the GPU; 0: unknown. */
  const most = (name) => (careful ? 0 : Math.min((speed(name) ?? 0) * limitMs, GROWTH * of(name).tried))

  // The GPU answered `done` units after what it had answered before, with `onIt` units given.
  function learn(done, onIt) {
    const at = now()
    const took = idle ? gpuTimeOf(at - since, waitMs) : at - since
    const known = of(kind)
    // The past is shortened before a new time is added, never within a bunch: its first answer
    // brings the time of them all.
    if (took > BUNCH_MS && known.ms > WINDOW_MS) {
      known.units *= WINDOW_MS / known.ms
      known.ms = WINDOW_MS
    }
    known.units += done
    known.ms += Math.max(took, 0.1) // a clock too coarse to see it: its smallest step
    known.tried = Math.max(known.tried, onIt)
    since = at
    idle = false
  }

  const mayEnter = (call) =>
    !calls || (!alone && !call.apart && call.kind === kind && queued + call.units <= most(kind))
  function admit() {
    while (waiting.length && mayEnter(waiting[0])) {
      const call = waiting.shift()
      if (!calls) {
        kind = call.kind
        since = now()
        idle = true
      }
      // More than may wait at once goes out in portions, with nothing beside it.
      alone = call.apart || call.units > most(kind)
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
      // (In portions no more was on the GPU than the last of them.)
      if (answered) learn(call.units - call.learned, call.learned ? call.units - call.learned : call.depth)
      alone = false
      admit()
    }
  }

  return {
    /**
     * Ask to submit `work`. → a place, at once or (a Promise of it) once there is room:
     * { alone: nothing else is on the GPU and the work goes out in portions, portion (below),
     * leave(answered): the GPU is done with it, or never got it }. `of`: its kernel; `apart`:
     * with nothing else on the GPU, before the calls that wait.
     */
    enter(work, { of: name = '', apart = false } = {}) {
      let place = null
      const call = { units: work, kind: name, apart, learned: 0, enter: (given) => (place = given) }
      if (apart) waiting.unshift(call)
      else waiting.push(call)
      admit()
      return place ?? new Promise((enter) => (call.enter = enter))
    },
    /** Units a millisecond of a kernel, or null while nothing of it was answered. */
    speed: (name = '') => speed(name),
    /** The units of one piece of a kernel, `first` while its speed is unknown. */
    piece(first, name = '') {
      const units = speed(name) ? speed(name) * PIECE_MS : first
      // The pieces grow like the rest: an answer that the browser's wait hides reads as a speed
      // ten times too high, and a piece as long as that would pass what a driver allows.
      return Math.min(careful ? units / 2 : units, GROWTH * of(name).tried || Infinity)
    },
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
      if (out < most(kind)) return
      await drained()
      learn(out, out)
      idle = true // until the next submit
      call.learned += out
      out = 0
    }
  }
}
