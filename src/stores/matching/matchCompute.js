// Which processor matches the pairs of a brute-force run: the decision function
// (core/computeDecision.js) with this computer's kept rates, and the measuring of rates it
// does not have yet. The two give equal matches, so a split is one shared queue
// (pairQueue.js) and the run may change its processor between two pairs.
//
// A unit is a pair of the run's mean size, and what it costs either processor is its
// descriptor comparisons (keypoints of A × keypoints of B): a rate is the comparisons done
// each second over that cost, whatever pairs a phase happened to hold. A kept rate is
// converted to another run's pairs by the cost, and measured again where that is far off
// (core/computeDecision.js ratesFor), as small pairs cost the GPU more than they compare.
// It is what all the pairs in flight of a processor did, divided by the wall time of a
// phase in which all of them were at work. The first pair says nothing of that: the GPU's time for it is its
// wait behind the others and the first upload. So the GPU is timed over a batch, from the
// verdict of the check on (gpuMatchRun.js). The check's one WASM match, times the cores,
// is only the most the CPU could do: where even that would not change the decision, the
// CPU is left out; else the run tries the split, times both, and keeps what that gave.

import { BOTH, CPU, GPU, REASONS, decide, decideAfterCheck, ratesFor } from '../../core/computeDecision.js'
import { rateEntry, rateOf } from '../../core/rateProbe.js'
import { loadProfile, saveRates } from '../stepDecision.js'

// A rate is taken over at least this long (ms).
const MIN_WINDOW_MS = 1000
// Pairs of each CPU lane in a timed phase: a phase of one each ends with some half done.
const PAIRS_PER_LANE = 2

const figure = (n) => n.toLocaleString('en', { maximumSignificantDigits: 3 })
const pps = (rate) => (rate > 0 ? `${figure(rate)} pairs/s` : 'no rate')

/**
 * @param {object} a
 * @param {object|null} a.gpuRun  the run's GPU router (gpuMatchRun.js), null without one
 * @param {string[]} a.processors  which of 'webgpu' and 'wasm' can match here
 * @param {(a, b, options, hooks) => Promise<object>} a.cpuMatch  WASM on a pool worker
 *   that is not the GPU's
 * @param {{name: string|null, key: string|null}} a.machine  stepDecision.js machineOf
 * @param {{flags: object, budget: object}} a.setup  stepDecision.js stepFlags
 * @param {{gpuShare: number|null}} [a.resumed]  the split the journal of a stopped run holds
 * @param {number} a.pairCount  the pairs of the run
 * @param {number} a.comparisons  what they compare at most: keypoints × keypoints, summed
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
  pairCount,
  comparisons,
  poolSize,
  cores,
  log,
  now = () => performance.now(),
}) {
  const limitMs = flags.measureLimitS * 1000
  const forced = budget.forced
  let profile = machine.key ? loadProfile(machine.key) : null
  const pairCost = comparisons / pairCount
  const work = (split = true) => ({
    units: pairCount,
    unitCost: { gpu: pairCost, cpu: pairCost },
    remeasureFactor: flags.remeasureFactor,
    processors,
    workers: poolSize,
    equalResults: true,
    split,
    splitGain: flags.splitGain,
  })
  // The one place that writes this step's rates to the machine profile. Each is a rate, or
  // null for a CPU that no phase timed, as it could not have helped. A processor that did
  // not end a pair within the time limit is kept nowhere: something else may have held it.
  function keepRates({ gpu, cpu = null, both = null }) {
    const rate = (r) => ({ rate: r > 0 ? r : null })
    const entry = rateEntry({
      gpu: rate(gpu),
      cpu: rate(cpu),
      both: both && { gpu: rate(both.gpu), cpu: rate(both.cpu) },
    })
    profile = saveRates(machine.key, 'match', entry, work())
  }
  // The kept rates as they apply to this run's pairs, or null.
  const kept = () => ratesFor('match', work(), profile)
  // Pairs each second of `compared` comparisons done in `ms`.
  const perSecond = (compared, ms) => compared / pairCost / (ms / 1000)

  let decision = decide('match', work(), profile, budget)
  // A continued run keeps the split it stopped with, unless a flag says otherwise.
  if (resumed && !forced && gpuRun)
    decision = { ...decide('match', work(), profile, { ...budget, forced: BOTH }), gpuShare: resumed.gpuShare }
  // What runs now. A split that the decision (not a flag) asks for starts once it is
  // known how many workers the verification leaves to the CPU's part.
  let running = !gpuRun ? CPU : forced || decision.backend !== BOTH ? decision.backend : GPU
  // The phase being timed: 'gpu' (the GPU alone), 'both' or 'cpu' (the CPU alone). `from`
  // is null until it starts.
  let window =
    running !== CPU && !forced && (decision.probe || decision.backend === BOTH) ? { phase: 'gpu', from: null } : null

  if (gpuRun && running === CPU)
    log(`The pairs go to the CPU on this computer (reason ${decision.reason})`, 'info', 'Matching')

  let inFlight = 1
  let splitLanes = 0
  // The GPU's rate alone, from this run's first batch, until both are kept, and the
  // comparisons of one match of that batch (of the gate or in full).
  let gpuAlone = 0,
    batchMatch = 0
  const pairs = { [GPU]: 0, [CPU]: 0 }
  let cpuCompared = 0,
    cpuMatched = 0,
    cpuTaken = 0, // pairs the CPU has started in a split or a timed phase
    verifyMs = 0
  // What the CPU's last pairs go by (cpuTakes).
  let gpuRate = 0,
    cpuThreadRate = 0

  const cpuRoute = gpuRun && {
    async match(descA, descB, { dim, ratioThreshold, crossCheck }, hooks) {
      const res = await cpuMatch(descA, descB, { dim, ratioThreshold, crossCheck }, hooks)
      cpuCompared += (descA.length / dim) * (descB.length / dim)
      cpuMatched++
      return res
    },
  }

  const cpuAloneLanes = () => Math.max(1, Math.min(inFlight, poolSize))

  function toCpu() {
    running = CPU
    window = null
    decision = decide('match', { ...work(), processors: [CPU] }, profile, { ...budget, forced: null })
    log(`The GPU cannot go on, so the CPU takes the pairs that remain (reason ${decision.reason})`, 'warn', 'Matching')
  }

  /** How many pairs each processor may have in flight now. */
  function lanes() {
    if (gpuRun && running !== CPU && gpuRun.lost()) toCpu()
    if (running === CPU) return { gpu: 0, cpu: gpuRun ? cpuAloneLanes() : inFlight }
    if (running !== BOTH) return { gpu: inFlight, cpu: 0 }
    // A forced split leaves one worker to the GPU and one to the verification.
    const wanted = forced ? Math.max(1, poolSize - 2) : splitLanes
    const cpu = Math.max(0, Math.min(wanted, inFlight - 1))
    return { gpu: inFlight - cpu, cpu }
  }

  // Whether the CPU, beside the GPU, takes one of the `left` pairs: not when the GPU
  // would have done them all before one CPU thread did one.
  const cpuTakes = (left) => forced === BOTH || !(cpuThreadRate > 0) || left > gpuRate / cpuThreadRate

  function apply(next, rates) {
    const was = running
    decision = next
    running = next.backend
    if (running === was) return
    const what = { [GPU]: 'the GPU', [CPU]: 'the CPU', [BOTH]: 'the GPU and the CPU at once' }
    log(
      `The pairs that remain go to ${what[running]} — GPU ${pps(rates.gpu)}, CPU ${pps(rates.cpu)} ` +
        `(reason ${next.reason})`,
      'info',
      'Matching',
    )
  }

  const mark = (phase) => ({
    phase,
    from: now(),
    compared: gpuRun.stats().compared,
    matched: gpuRun.stats().matched,
    cpuCompared,
    cpuMatched,
    cpuTaken,
    verifyMs,
    gpuPairs: pairs[GPU],
    cpuPairs: pairs[CPU],
  })

  // The GPU alone has been timed: what the rest of the run does.
  function afterGpu(ms, { compared, matched, check }) {
    const batch = compared - window.compared
    const rate = perSecond(batch, ms)
    batchMatch = batch / (matched - window.matched)
    const verifyBusy = (verifyMs - window.verifyMs) / ms
    // The GPU's worker and the ones that verify stay free; the CPU's pairs take the places
    // in flight of as many GPU pairs.
    splitLanes = Math.max(0, Math.min(poolSize - 1 - Math.ceil(verifyBusy), inFlight - 1))
    window = null
    // The most `threads` could do: the check's one match on each core at once. A check
    // over the time limit says nothing of it.
    const units = (check.nA * check.nB) / pairCost
    const one = [{ ms: check.cpuMs, done: check.cpuMs <= limitMs, failed: null }]
    const atMost = (threads) =>
      threads > 0 ? rateOf(one, { units, parallel: Math.min(threads, cores), limitMs }).rate : null
    gpuAlone = gpuRate = rate
    cpuThreadRate = atMost(1) ?? 0
    // A continued run splits as it did, whatever is measured now.
    if (resumed) return apply(decision, { gpu: rate, cpu: atMost(splitLanes) })
    if (!(rate > 0)) return
    log(
      `Matching rates, in pairs of ${figure(pairCost)} comparisons: the GPU did ${pps(rate)} ` +
        `(its first pair alone ${pps(perSecond(check.nA * check.nB, check.gpuMs))}), the CPU at most ` +
        `${pps(atMost(1))} a thread; CPU workers free beside the GPU: ${splitLanes}`,
      'info',
      'Matching',
    )
    const known = kept()
    if (known) {
      gpuRate = known.gpu
      apply(decideAfterCheck('match', work(splitLanes > 0), profile, budget, GPU), known)
      // Rates of one processor at a time only: time the two at once.
      if (running === BOTH && !known.both) {
        gpuAlone = known.gpu
        window = mark('both')
      }
      return
    }
    if (!machine.key) return
    const most = atMost(cpuAloneLanes())
    const best = {
      rates: { match: { gpu: rate, cpu: most, both: { gpu: rate, cpu: atMost(splitLanes) } } },
    }
    const could = decide('match', work(splitLanes > 0), best, budget)
    if (could.backend === GPU) {
      decision = could
      if (check.cpuMs <= limitMs) keepRates({ gpu: rate })
      return
    }
    // The CPU may help: try it, and time what it does.
    running = splitLanes > 0 ? BOTH : CPU
    decision = { ...could, backend: running, gpuShare: null, reason: REASONS.noProfile }
    log(
      `Timing ${running === BOTH ? 'the GPU and the CPU at once' : 'the CPU'} on the pairs that remain, ` +
        `as the CPU may help (reason ${decision.reason})`,
      'info',
      'Matching',
    )
    window = mark(running === BOTH ? 'both' : 'cpu')
  }

  // A phase with the CPU at work has been timed.
  function afterCpu(ms, { compared }) {
    const gpu = perSecond(compared - window.compared, ms)
    const cpu = perSecond(cpuCompared - window.cpuCompared, ms)
    // The CPU takes the other end of the list: where its pairs were not like the batch's
    // (the gate's samples beside full matches), its rate is of other work.
    const its = (cpuCompared - window.cpuCompared) / (cpuMatched - window.cpuMatched)
    const unlike = Math.max(its / batchMatch, batchMatch / its) > flags.remeasureFactor
    const { phase } = window
    window = null
    log(
      `Matching rates of the ${phase} phase: GPU ${pps(gpu)}, CPU ${pps(cpu)}` +
        (unlike && cpu > 0 ? `, on pairs unlike the GPU's, which says nothing` : ''),
      'info',
      'Matching',
    )
    // No pair in the time limit, or none to compare with: the run goes on without the CPU,
    // and nothing is kept.
    if (!(cpu > 0) || unlike)
      return apply(
        { ...decision, backend: GPU, gpuShare: null, reason: REASONS.onlyRate },
        { gpu: gpuAlone, cpu: null },
      )
    if (phase === 'both') {
      if (!(gpu > 0)) return
      keepRates({ gpu: gpuAlone, cpu, both: { gpu, cpu } })
    } else keepRates({ gpu: gpuAlone, cpu, both: kept()?.both })
    apply(decide('match', work(splitLanes > 0), profile, budget), { gpu: phase === 'both' ? gpu : gpuAlone, cpu })
    // The CPU alone may do more than beside the GPU: time it that way too.
    if (phase === 'both' && running === CPU) window = mark('cpu')
  }

  // One more pair has ended, `left` not taken yet.
  function measure(left) {
    // A phase counts while every lane is at work: with no pair left they empty, and a
    // later pass starts it again.
    if (left === 0) {
      window = { phase: window.phase, from: null }
      return
    }
    const stats = gpuRun.stats()
    if (window.from == null) {
      // The GPU's starts at the check's verdict: it waits for it.
      if (stats.check) window = mark(window.phase)
      return
    }
    const ms = now() - window.from
    if (window.phase === 'gpu') {
      const done = pairs[GPU] - window.gpuPairs
      // A full match's check is waited for, as the gate's samples are too small to time
      // the CPU by; the time limit ends the wait.
      const enough = ms >= MIN_WINDOW_MS && done >= inFlight && stats.check.full
      if (done > 0 && (enough || ms >= limitMs)) afterGpu(ms, stats)
      return
    }
    const done = pairs[CPU] - window.cpuPairs
    const busy = lanes().cpu
    if (ms < MIN_WINDOW_MS || (done < PAIRS_PER_LANE * busy && ms < limitMs)) return
    // Where the CPU left the last pairs to the GPU (cpuTakes), its lanes were not all at
    // work: nothing was timed.
    if (cpuTaken - window.cpuTaken < busy || (running === BOTH && !cpuTakes(left))) window = null
    else afterCpu(ms, stats)
  }

  return {
    /** The pairs the run may have in flight (the memory it reserved is for these). */
    setInFlight: (n) => {
      inFlight = n
    },
    lanes,
    cpuTakes,
    /** The matcher of a pair that `side` took; null: the pool, as without a GPU. */
    route(side) {
      if (side === GPU) return gpuRun
      if (running !== BOTH && window?.phase !== 'cpu') return null
      cpuTaken++
      return cpuRoute
    },
    /** The GPU's share of a fixed split, or null. */
    gpuShare: () => (running === BOTH ? decision.gpuShare : null),
    /**
     * A pair ended on `side`, `left` not taken yet; `verificationMs`: what its
     * verification took on a worker.
     */
    pairDone(side, { verificationMs = 0 } = {}, left = Infinity) {
      pairs[side]++
      verifyMs += verificationMs
      if (window && gpuRun && !gpuRun.lost()) measure(left)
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
