// Which processor matches the pairs of a brute-force run: the decision function
// (core/computeDecision.js) with this computer's kept rates, and the measuring of rates it
// does not have yet. The two give equal matches, so a split is one shared queue
// (pairQueue.js) and the run may change its mind between two pairs.
//
// A rate is in descriptor comparisons (a row of A against a row of B) each second, so it
// holds for photos of any size. The CPU's is taken from the check of the first pair
// (gpuMatchRun.js): one WASM match, times the cores that would run beside each other. The
// GPU's is not: the first pair's time is its wait behind the other pairs in flight and the
// first upload, not what the GPU does with many pairs at once. It is what the run gets
// through after the check's verdict, over a second and as many pairs as are in flight.
// A split that starts is timed the same way, both processors at once, and dropped where it
// is not enough faster than the faster one alone.

import { BOTH, CPU, GPU, decide, decideAfterCheck } from '../../core/computeDecision.js'
import { rateEntry, rateOf } from '../../core/rateProbe.js'
import { loadProfile, saveRates } from '../stepDecision.js'

// A rate is taken over at least this long (ms).
const MIN_WINDOW_MS = 1000

const gcps = (rate) => (rate > 0 ? `${(rate / 1e9).toFixed(2)} G comparisons/s` : 'no rate')

/**
 * @param {object} a
 * @param {object|null} a.gpuRun  the run's GPU router (gpuMatchRun.js), null without one
 * @param {string[]} a.processors  which of 'webgpu' and 'wasm' can match here
 * @param {(a, b, options, hooks) => Promise<object>} a.cpuMatch  WASM on a pool worker
 *   that is not the GPU's
 * @param {{name: string|null, key: string|null}} a.machine  stepDecision.js machineOf
 * @param {{flags: object, budget: object}} a.setup  stepDecision.js stepFlags
 * @param {{gpuShare: number|null}} [a.resumed]  the split the journal of a stopped run holds
 * @param {number} a.units  the comparisons of all the pairs, for the estimate
 * @param {number} a.poolSize  compute workers
 * @param {number} a.cores  processor cores, as far as more threads are faster
 */
export function createMatchCompute({
  gpuRun = null,
  processors,
  cpuMatch,
  machine,
  setup: { flags, budget },
  resumed = null,
  units = 0,
  poolSize,
  cores,
  log,
  now = () => performance.now(),
}) {
  const limitMs = flags.measureLimitS * 1000
  const forced = budget.forced
  let profile = machine.key ? loadProfile(machine.key) : null
  const work = (split = true) => ({
    units,
    processors,
    workers: poolSize,
    equalResults: true,
    split,
    splitGain: flags.splitGain,
  })

  let decision = decide('match', work(), profile, budget)
  // A continued run keeps the split it stopped with, unless a flag says otherwise.
  if (resumed && !forced && gpuRun)
    decision = { ...decide('match', work(), profile, { ...budget, forced: BOTH }), gpuShare: resumed.gpuShare }
  // What runs now. A split that the decision (not a flag) asks for starts once it is
  // known how many workers the verification leaves to the CPU's part.
  let running = !gpuRun ? CPU : forced || decision.backend !== BOTH ? decision.backend : GPU
  // The measuring under way: 'gpu' (the GPU alone) or 'both'.
  let window = running !== CPU && !forced && (decision.probe || decision.backend === BOTH) ? { phase: 'gpu' } : null

  if (gpuRun && running === CPU)
    log(`Matching: the pairs go to the CPU on this computer (reason ${decision.reason})`, 'info')

  let inFlight = 1
  let splitLanes = 0
  const pairs = { [GPU]: 0, [CPU]: 0 }
  let cpuCompared = 0,
    cpuTaken = 0, // pairs the CPU has started beside the GPU
    verifyMs = 0
  // The two rates the CPU's last pairs go by (cpuTakes).
  let gpuRate = 0,
    cpuThreadRate = 0

  const cpuRoute = gpuRun && {
    async match(descA, descB, { dim, ratioThreshold, crossCheck }, hooks) {
      const res = await cpuMatch(descA, descB, { dim, ratioThreshold, crossCheck }, hooks)
      cpuCompared += (descA.length / dim) * (descB.length / dim)
      return res
    },
  }

  function toCpu() {
    running = CPU
    window = null
    decision = decide('match', { ...work(), processors: [CPU] }, profile, { ...budget, forced: null })
    log(`Matching: the GPU cannot go on, so the CPU takes the pairs that remain (reason ${decision.reason})`, 'warn')
  }

  /** How many pairs each processor may have in flight now. */
  function lanes() {
    if (gpuRun && running !== CPU && gpuRun.lost()) toCpu()
    if (running === CPU) return { gpu: 0, cpu: gpuRun ? Math.max(1, Math.min(inFlight, poolSize)) : inFlight }
    if (running !== BOTH) return { gpu: inFlight, cpu: 0 }
    // A forced split leaves one worker to the GPU and one to the verification.
    const wanted = forced ? Math.max(1, poolSize - 2) : splitLanes
    const cpu = Math.max(0, Math.min(wanted, inFlight - 1))
    return { gpu: inFlight - cpu, cpu }
  }

  // The CPU's rate with `threads` matching side by side, from the check's one WASM match.
  const cpuRate = (check, threads) =>
    threads > 0
      ? rateOf([{ ms: check.cpuMs, done: check.cpuMs <= limitMs, failed: null }], {
          units: check.nA * check.nB,
          parallel: Math.min(threads, cores),
          limitMs,
        })
      : null

  function apply(next, rates) {
    const was = running
    decision = next
    running = next.backend
    if (running === was) return
    const what = { [GPU]: 'the GPU', [CPU]: 'the CPU', [BOTH]: 'the GPU and the CPU at once' }
    log(
      `Matching: the pairs that remain go to ${what[running]} — GPU ${gcps(rates.gpu)}, CPU ${gcps(rates.cpu)} ` +
        `(reason ${next.reason})`,
      'info',
    )
  }

  // The GPU alone has been timed: what the rest of the run does.
  function afterGpu(ms, { compared, check }) {
    const rate = (compared - window.compared) / (ms / 1000)
    const verifyBusy = (verifyMs - window.verifyMs) / ms
    // The GPU's worker and the ones that verify stay free; the CPU's pairs take the places
    // in flight of as many GPU pairs.
    splitLanes = Math.max(0, Math.min(poolSize - 1 - Math.ceil(verifyBusy), inFlight - 1))
    window = null
    gpuRate = rate
    cpuThreadRate = cpuRate(check, 1).rate
    // A continued run splits as it did, whatever is measured now.
    if (resumed) return apply(decision, { gpu: rate, cpu: cpuRate(check, splitLanes)?.rate ?? null })
    if (!(rate > 0)) return
    if (decision.probe && machine.key) {
      const alone = cpuRate(check, Math.min(poolSize, inFlight))
      if (!alone) return
      profile = saveRates(machine.key, 'match', rateEntry({ gpu: { rate }, cpu: alone }))
    }
    const entry = profile?.rates?.match
    if (!entry) return
    const both = entry.both ?? { gpu: entry.gpu, cpu: cpuRate(check, splitLanes)?.rate ?? null }
    log(
      `Matching rates: the GPU did ${gcps(rate)} of this run's pairs (${gcps((check.nA * check.nB * 1000) / check.gpuMs)} ` +
        `for its first pair alone), one CPU thread ${gcps(cpuThreadRate)}; kept: GPU ${gcps(entry.gpu)}, ` +
        `CPU ${gcps(entry.cpu)}; CPU workers free beside the GPU: ${splitLanes}`,
      'info',
    )
    gpuRate = entry.gpu
    const known = { ...profile, rates: { ...profile.rates, match: { ...entry, both } } }
    apply(decideAfterCheck('match', work(splitLanes > 0), known, budget, GPU), entry)
    // A split not timed yet: time the two at once.
    if (running === BOTH && !entry.both) window = { phase: 'both', ...mark() }
  }

  // Both at once have been timed: the split stays only where that is enough faster.
  function afterBoth(ms, { compared }) {
    const gpu = (compared - window.compared) / (ms / 1000)
    const cpu = (cpuCompared - window.cpuCompared) / (ms / 1000)
    window = null
    log(`Matching rates with both at once: GPU ${gcps(gpu)}, CPU ${gcps(cpu)}`, 'info')
    if (!(gpu > 0)) return
    profile = saveRates(machine.key, 'match', { ...profile.rates.match, both: { gpu, cpu: cpu > 0 ? cpu : null } })
    apply(decide('match', work(), profile, budget), { gpu, cpu })
  }

  const mark = () => ({
    from: now(),
    compared: gpuRun.stats().compared,
    cpuCompared,
    cpuTaken,
    verifyMs,
    gpuPairs: pairs[GPU],
    cpuPairs: pairs[CPU],
  })

  function measure() {
    const stats = gpuRun.stats()
    if (window.phase === 'gpu') {
      // The window starts at the check's verdict: the GPU waits for it.
      if (!stats.check) return
      if (window.from == null) {
        window = { phase: 'gpu', ...mark() }
        return
      }
    }
    const ms = now() - window.from
    if (window.phase === 'gpu') {
      const done = pairs[GPU] - window.gpuPairs
      // A full match's check is waited for, as the gate's samples are too small to time
      // the CPU by; a time limit ends the wait.
      const enough = ms >= MIN_WINDOW_MS && done >= inFlight && stats.check.full
      if (done > 0 && (enough || ms >= limitMs)) afterGpu(ms, stats)
    } else {
      // Every one of the CPU's lanes has done a pair, or the limit is reached.
      const done = pairs[CPU] - window.cpuPairs
      const lanesBusy = lanes().cpu
      if (ms < MIN_WINDOW_MS || (done < lanesBusy && ms < limitMs)) return
      // Where the CPU left the last pairs to the GPU (cpuTakes), nothing was timed.
      if (cpuTaken - window.cpuTaken < lanesBusy) window = null
      else afterBoth(ms, stats)
    }
  }

  return {
    /** The pairs the run may have in flight (the memory it reserved is for these). */
    setInFlight: (n) => {
      inFlight = n
    },
    lanes,
    /** The matcher of a pair that `side` took; null: the pool, as without a GPU. */
    route(side) {
      if (side === GPU) return gpuRun
      if (running !== BOTH) return null
      cpuTaken++
      return cpuRoute
    },
    /** The GPU's share of a fixed split, or null. */
    gpuShare: () => (running === BOTH ? decision.gpuShare : null),
    /**
     * Whether the CPU, beside the GPU, takes one of the `left` pairs: not when the GPU
     * would have done them all before one CPU thread did one.
     */
    cpuTakes: (left) => forced === BOTH || !(cpuThreadRate > 0) || left > gpuRate / cpuThreadRate,
    /** A pair ended on `side`; `verificationMs`: what its verification took on a worker. */
    pairDone(side, { verificationMs = 0 } = {}) {
      pairs[side]++
      verifyMs += verificationMs
      if (window && gpuRun && !gpuRun.lost()) measure()
    },
    /** What a journal keeps of the split, or undefined while one processor runs. */
    split() {
      if (running === BOTH) return { gpuShare: decision.gpuShare }
      // A continued run's split that has not started yet stays in its journal.
      return resumed && window ? resumed : undefined
    },
    /** The pairs each processor has matched. */
    units: () => ({ gpu: pairs[GPU], cpu: pairs[CPU] }),
    /** What the run's log says of its processors. */
    summary() {
      return (
        `Matching processors: ${pairs[GPU].toLocaleString('en')} pairs on the GPU, ` +
        `${pairs[CPU].toLocaleString('en')} on the CPU; adapter ${machine.name ?? 'none'}, ` +
        `${poolSize} workers, ${inFlight} pairs in flight (reason ${decision.reason})`
      )
    },
    /** The processor of the pairs that start now. */
    get backend() {
      return running
    },
  }
}
