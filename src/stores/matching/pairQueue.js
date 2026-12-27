// The image pairs of a pass, taken by the lanes of the GPU and of the CPU until none is
// left. A lane is one pair in flight. Alone, a processor takes the pairs in the order of
// the list. Together, in one shared queue, the GPU goes on from the front and the CPU
// takes from the back: the GPU's descriptor cache follows the order of the list
// (workers/gpu/matchGpu.js), which the CPU's pairs do not then enter, and the two share
// few images until they meet. With a fixed share, which pairs are whose is said before
// the pass starts (core/computeDecision.js onGpuUnit), and a processor left alone takes
// the other's pairs too.

import { CPU, GPU, onGpuUnit } from '../../core/computeDecision.js'

/**
 * Run `run(i, side, left)` once for each `i` of [0, count), `side` the processor whose lane
 * took it and `left()` the pairs nobody has taken yet. Resolves when every taken pair has
 * ended; rejects with the first error of `run`, after which no further pair is taken.
 *
 * @param {number} count
 * @param {(i: number, side: string, left: () => number) => Promise<void>} run
 * @param {object} options
 * @param {() => {gpu: number, cpu: number}} options.lanes  how many pairs each processor
 *   may have in flight now; asked again after every pair, so a change takes effect in the
 *   middle of a pass
 * @param {number} [options.inFlight]  the most pairs of both processors at once, which is
 *   what the run reserved memory for: while one processor's pairs run out, the other starts
 *   only as many as have ended
 * @param {() => number|null} [options.gpuShare]  the GPU's share of a fixed split; null:
 *   one shared queue
 * @param {(i: number) => number} [options.unitOf]  the unit of a fixed split that pair `i`
 *   is, where the list is a part of a longer one: a continued run then splits as it did
 * @param {(left: number) => boolean} [options.cpuTakes]  whether the CPU, beside the GPU
 *   in a shared queue, still takes a pair when `left` are not taken yet: near the end the
 *   GPU alone would have done them all before the CPU did one
 * @param {() => boolean} [options.cancelled]  true: no further pair is taken
 */
export function drainPairs(
  count,
  run,
  {
    lanes,
    inFlight = Infinity,
    gpuShare = () => null,
    unitOf = (i) => i,
    cpuTakes = () => true,
    cancelled = () => false,
  },
) {
  const taken = new Uint8Array(count)
  let left = count
  const running = { [GPU]: 0, [CPU]: 0 }
  let front = 0,
    back = count - 1
  // Where each processor stands among its own pairs of a fixed split.
  const own = { [GPU]: 0, [CPU]: 0 }
  let failure = null
  const remaining = () => left

  // The pair `side` would take now, or -1.
  const next = (side, wanted) => {
    if (!left || failure || cancelled()) return -1
    const beside = side === GPU ? wanted.cpu > 0 : wanted.gpu > 0
    const share = beside ? gpuShare() : null
    if (share != null) {
      let i = own[side]
      while (i < count && (taken[i] || onGpuUnit(unitOf(i), share) !== (side === GPU))) i++
      own[side] = i
      return i < count ? i : -1
    }
    if (beside && side === CPU) {
      if (!cpuTakes(left)) return -1
      while (taken[back]) back--
      return back
    }
    while (taken[front]) front++
    return front
  }

  return new Promise((resolve, reject) => {
    const fill = () => {
      const wanted = lanes()
      for (const [side, n] of [
        [GPU, wanted.gpu],
        [CPU, wanted.cpu],
      ])
        while (running[side] < n && running[GPU] + running[CPU] < inFlight && next(side, wanted) >= 0) lane(side)
      if (running[GPU] || running[CPU]) return
      if (failure) reject(failure.error)
      else resolve()
    }
    const lane = async (side) => {
      running[side]++
      try {
        for (;;) {
          const wanted = lanes()
          if (running[side] > (side === GPU ? wanted.gpu : wanted.cpu)) return
          const i = next(side, wanted)
          if (i < 0) return
          taken[i] = 1
          left--
          await run(i, side, remaining)
          // The pair may have changed the lanes: start those that are missing.
          fill()
        }
      } catch (error) {
        failure ??= { error }
      } finally {
        running[side]--
        fill()
      }
    }
    fill()
  })
}
