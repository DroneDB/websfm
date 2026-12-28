// Which processor a step runs on: the GPU, the CPU (WASM), or both at once. Pure: the
// step's work, the machine profile (machineProfile.js) and the budget go in, the decision
// comes out, and the same inputs always give the same one. Measuring the rates is
// rateProbe.js; a run reaches this through stores/stepDecision.js.
//
// `work` says what the step has to do, in numbers the caller knows before it starts:
//   units            items to process (the unit the step's rates count)
//   processors       which of 'webgpu' and 'wasm' can run it here (default both): the step
//                    has no other path, there is no GPU, or the user turned it off
//   workers, batch, tilePx   passed on; the batch shrinks to what the VRAM holds
//   unitCost         { gpu, cpu }: what one unit costs each processor, where that changes
//                    from project to project and not alike for the two (for texture, the
//                    pixels of a z-buffer and the faces of the mesh). Rates measured at
//                    another cost are converted, and hold only near it (ratesFor)
//   vramItemBytes, largestBufferBytes   what the GPU needs at once, with the smallest tiles
//   ramBytes         { gpu, cpu }: what each processor's part holds in RAM
//   equalResults     both processors give the same bytes, so the units may come from one
//                    queue (gpuShare null) and move while the step runs; otherwise a split
//                    has a fixed share, and no unit moves once the first has started
//   split            false: the step cannot run both at once
//   keepsChoice      the results differ, and a work stays on the processor it was made with:
//                    only rates of this very work count, none converted, and the other
//                    processor must be faster by `switchMargin`
//   slowGpuRate      what a slow GPU does, in `unitCost.gpu` a second: how long the run can
//                    take at the worst follows from it with nothing measured (measuringPays)
// `budget` = { freeRamBytes, forced: null | 'webgpu' | 'wasm' | 'both', gpuShare }: the
// forced processor, and the GPU's share of a forced split.

import { chosenFor, entriesOf, isMeasured, reachOf, workDistance } from './machineProfile.js'
import { COMPUTE_TUNING } from './tuning.js'

export const GPU = 'webgpu'
export const CPU = 'wasm'
export const BOTH = 'both'

export const STEPS = ['match', 'depth-full', 'depth-fast', 'ortho', 'texture', 'sift', 'fusion']

/** Why a decision is what it is: stable codes, for the log and the messages. */
export const REASONS = Object.freeze({
  forced: 'forced',
  forcedUnavailable: 'forced-unavailable', // the forced processor cannot run the step
  noGpu: 'no-gpu',
  noCpu: 'no-cpu',
  gpuTooSmall: 'gpu-too-small',
  gpuFailed: 'gpu-failed', // it gave an error when it was measured
  noProfile: 'no-profile', // start here and measure
  smallRun: 'small-run', // a measurement costs more than it can save: the GPU, unmeasured
  ramLimit: 'ram-limit', // only this one fits in the free RAM
  ramShort: 'ram-short', // neither fits: the one that needs less
  noRate: 'no-rate', // neither measured a rate in its time limit
  onlyRate: 'only-rate', // the other did not finish its unit in the time limit
  gpuFaster: 'gpu-faster',
  cpuFaster: 'cpu-faster',
  equalRates: 'equal-rates',
  keptChoice: 'kept-choice', // measured with another number of workers: as it was made
  withinMargin: 'within-margin', // the other is faster, but not by enough to change the result
  splitFaster: 'split-faster',
  resultsDiffer: 'results-differ', // measured once units had started: the next run follows
})

/** Whether unit `i` of a fixed split is the GPU's: `gpuShare` of any run of units, evenly. */
export const onGpuUnit = (i, gpuShare) => Math.floor((i + 1) * gpuShare) > Math.floor(i * gpuShare)

/**
 * Whether measuring the processors can pay for this run. Without it the run goes to the GPU,
 * so what it can save is a part of what a slow GPU (`work.slowGpuRate`) would take. The run
 * leaves the GPU for a processor faster by `switchMargin` at least, which saves
 * margin / (1 + margin) of that time: this must be more than a measurement costs. A step that
 * gives no slow rate is always measured.
 */
export function measuringPays(work) {
  const { slowGpuRate, unitCost, units } = work
  if (!(slowGpuRate > 0)) return true
  const margin = work.switchMargin ?? COMPUTE_TUNING.switchMargin
  const slowS = (units * (unitCost?.gpu ?? 1)) / slowGpuRate
  return (slowS * margin) / (1 + margin) > (work.measureCostS ?? COMPUTE_TUNING.measureCostS)
}

/**
 * What the profile knows of `step` for this work: the entry measured on the work nearest to
 * it, the rates converted to what a unit costs here, or null where there is none from the
 * same number of workers and at most `remeasureFactor` times larger or smaller (none but this
 * very work with `keepsChoice`). A step that gives no `unitCost` takes the rates as they are.
 */
export function ratesFor(step, work, profile) {
  let entry = null,
    distance = reachOf(work)
  for (const e of entriesOf(profile?.rates?.[step])) {
    const d = workDistance(e, work)
    if (d < distance || (!entry && d === distance)) [entry, distance] = [e, d]
  }
  if (!entry) return null
  const convert = (rate, side) => {
    const then = entry.unitCost?.[side],
      now = work.unitCost?.[side]
    if (!(rate > 0)) return null
    return then > 0 && now > 0 ? (rate * then) / now : rate
  }
  const here = ({ gpu, cpu }) => ({ gpu: convert(gpu, 'gpu'), cpu: convert(cpu, 'cpu') })
  return {
    ...here(entry),
    ...(entry.both && { both: here(entry.both) }),
    ...(entry.atMost && { atMost: here(entry.atMost) }),
    ...(entry.failed && { failed: entry.failed }),
  }
}

const gpuTooSmall = (work, gpu) =>
  (gpu?.usableVramBytes > 0 && work.vramItemBytes > gpu.usableVramBytes) ||
  (gpu?.maxBufferBytes > 0 && work.largestBufferBytes > gpu.maxBufferBytes)

const FASTER = { [GPU]: REASONS.gpuFaster, [CPU]: REASONS.cpuFaster }

/** Whether a decision with `keepsChoice` is one to keep: not that of a limit, or unmeasured. */
export const isChoice = ({ reason }) =>
  [REASONS.gpuFaster, REASONS.cpuFaster, REASONS.equalRates, REASONS.withinMargin, REASONS.keptChoice].includes(reason)

// The processor a run stays on while the other is not faster by `margin`. With `keepsChoice`
// it is the one this work was made with, at first the GPU: a project must not get another
// result because a measurement scattered.
const stayOn = (step, work, profile) =>
  work.keepsChoice
    ? { stay: chosenFor(profile, step, work) ?? GPU, margin: work.switchMargin ?? COMPUTE_TUNING.switchMargin }
    : { stay: CPU, margin: 0 }

/** The rate under which the CPU's changes nothing for this work, beside a GPU of rate `gpu`. */
export function leastCpuRate(step, work, profile, gpu) {
  const { stay, margin } = stayOn(step, work, profile)
  return stay === CPU ? gpu / (1 + margin) : gpu * (1 + margin)
}

// → [backend, reason] for the rates of the two processors.
function fasterOf({ gpu, cpu }, step, work, profile) {
  const rate = { [GPU]: gpu, [CPU]: cpu }
  const { stay, margin } = stayOn(step, work, profile)
  const other = stay === CPU ? GPU : CPU
  if (rate[other] > (1 + margin) * rate[stay]) return [other, FASTER[other]]
  if (rate[other] > rate[stay]) return [stay, REASONS.withinMargin]
  return [stay, rate[other] === rate[stay] ? REASONS.equalRates : FASTER[stay]]
}

/**
 * → { backend, gpuShare, workers, batch, tilePx, estimateS, atLeast, probe, reason }.
 * `probe`: the profile has nothing on this step and measuring can pay, so this is where to
 * start and measure, not a decision (never for a forced processor).
 * `atLeast`: the estimate is a lower bound, as the unit did not finish in its time limit.
 */
export function decide(step, work, profile, budget = {}) {
  if (!STEPS.includes(step)) throw new Error(`decide: unknown step "${step}"`)
  const entry = ratesFor(step, work, profile)
  const processors = work.processors ?? [GPU, CPU]
  const hasGpu = processors.includes(GPU),
    hasCpu = processors.includes(CPU)
  if (!hasGpu && !hasCpu) throw new Error(`decide: no processor for "${step}"`)

  const answer = (backend, reason, { gpuShare = null, probe = false, rate = null, bound = null } = {}) => {
    const vram = profile?.gpu?.usableVramBytes
    let batch = work.batch ?? 1
    if (backend !== CPU && vram > 0 && work.vramItemBytes > 0)
      batch = Math.max(1, Math.min(batch, Math.floor(vram / work.vramItemBytes)))
    const known = rate ?? bound
    return {
      backend,
      gpuShare,
      workers: work.workers ?? 1,
      batch,
      tilePx: work.tilePx ?? null,
      estimateS: known > 0 ? work.units / known : null,
      atLeast: !(rate > 0) && bound > 0,
      probe,
      reason,
    }
  }
  // One processor, with what the profile knows of its speed.
  const one = (backend, reason, extra) => {
    const side = backend === GPU ? 'gpu' : 'cpu'
    return answer(backend, reason, { rate: entry?.[side] ?? null, bound: entry?.atMost?.[side] ?? null, ...extra })
  }

  // A forced processor comes first, over every estimate and size.
  const { forced = null } = budget
  if (forced === BOTH && hasGpu && hasCpu) {
    const share = Math.min(1, Math.max(0, budget.gpuShare ?? 0.5))
    return answer(BOTH, REASONS.forced, { gpuShare: share })
  }
  if (forced === GPU && hasGpu) return one(GPU, REASONS.forced)
  if (forced === CPU && hasCpu) return one(CPU, REASONS.forced)
  const unavailable = forced ? REASONS.forcedUnavailable : null

  const pays = measuringPays(work)
  // A work measured with another number of workers is not measured again: it stays.
  const kept = work.keepsChoice && !entry && isMeasured(profile, step, work) ? chosenFor(profile, step, work) : null
  const probe = !entry && pays && !kept
  if (!hasGpu) return one(CPU, unavailable ?? REASONS.noGpu, { probe })
  if (gpuTooSmall(work, profile?.gpu) && hasCpu) return one(CPU, unavailable ?? REASONS.gpuTooSmall, { probe })
  if (!hasCpu) return one(GPU, unavailable ?? REASONS.noCpu, { probe })

  const ram = { gpu: work.ramBytes?.gpu ?? 0, cpu: work.ramBytes?.cpu ?? 0 }
  const free = budget.freeRamBytes ?? Infinity
  const fitsGpu = ram.gpu <= free,
    fitsCpu = ram.cpu <= free
  if (!fitsGpu && !fitsCpu) return one(ram.gpu < ram.cpu ? GPU : CPU, REASONS.ramShort)
  if (pays && kept && (kept === GPU ? fitsGpu : fitsCpu)) return one(kept, REASONS.keptChoice)
  if (!entry && fitsGpu) return one(GPU, pays ? REASONS.noProfile : REASONS.smallRun, { probe })
  if (!entry) return one(CPU, REASONS.ramLimit, { probe })
  if (!fitsGpu) return one(CPU, REASONS.ramLimit)
  if (!fitsCpu) return one(GPU, REASONS.ramLimit)

  const { gpu, cpu } = entry
  if (entry.failed?.gpu) return one(CPU, REASONS.gpuFailed)
  if (!(gpu > 0) && !(cpu > 0)) return one(GPU, REASONS.noRate)
  if (!(cpu > 0)) return one(GPU, REASONS.onlyRate)
  if (!(gpu > 0)) return one(CPU, REASONS.onlyRate)
  // Too small to be measured by itself: rates that a larger run left do not change its result.
  if (!pays) return one(GPU, REASONS.smallRun)

  const best = Math.max(gpu, cpu)
  if (work.split !== false && ram.gpu + ram.cpu <= free) {
    // The rates while both work, where they were measured; else the two single ones.
    const both = entry.both ?? entry
    if (both.gpu > 0 && both.cpu > 0) {
      const rate = both.gpu + both.cpu
      const gain = (work.splitGain ?? COMPUTE_TUNING.splitGain) - 1e-9
      if (rate - best >= gain * best) {
        const gpuShare = work.equalResults ? null : both.gpu / rate
        return answer(BOTH, REASONS.splitFaster, { gpuShare, rate })
      }
    }
  }
  return one(...fasterOf(entry, step, work, profile))
}

/**
 * The processors of the units that remain, for a step that measures on units of its own
 * run, `started` the processor it began on. Where both processors give the same bytes,
 * decide() says. Where they do not, the run stays where it started, as some of its units
 * are done; the next run has the rates from the start. (A step that measures before its
 * first unit follows decide() at once: stores/stepDecision.js planStep.) A processor that did not end one unit in the time limit counts as one that failed:
 * the run leaves it.
 */
export function decideAfterCheck(step, work, profile, budget, started) {
  const next = decide(step, work, profile, budget)
  if (work.equalResults || next.backend === started || next.reason === REASONS.forced) return next
  const rate = ratesFor(step, work, profile)?.[started === GPU ? 'gpu' : 'cpu']
  if (!(rate > 0)) return next
  return {
    ...next,
    backend: started,
    gpuShare: null,
    estimateS: work.units / rate,
    atLeast: false,
    reason: REASONS.resultsDiffer,
  }
}

/**
 * The depth method and its processor. `selected` is the user's 'auto', 'full' or 'fast';
 * `work` and `budgets` are { full, fast }, one for each method, as their rates and their
 * forced processors differ. → { method, decision, cause }: `cause` is why Auto took Fast
 * (the reason the Full method would have run on the CPU), else null.
 */
export function chooseDepthMethod(selected, work, profile, budgets = {}) {
  const of = (method, budget = budgets[method]) => decide(`depth-${method}`, work[method], profile, budget)
  if (selected !== 'auto') return { method: selected, decision: of(selected), cause: null }
  const full = of('full')
  if (full.backend !== CPU) return { method: 'full', decision: full, cause: null }
  // Forced on the CPU, yet still to be measured where nothing is known: the run needs an
  // estimate of its time.
  const fast = of('fast', { ...budgets.fast, forced: CPU })
  return {
    method: 'fast',
    decision: { ...fast, probe: !ratesFor('depth-fast', work.fast, profile) },
    cause: full.reason,
  }
}
