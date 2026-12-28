// Measures how fast a processor does one small real unit of a step's work, under a time
// limit, for the machine profile (machineProfile.js). The unit of work and the clock are
// given, so it runs the same in a worker and in a test.

import { COMPUTE_TUNING } from './tuning.js'

const limitOf = (limitMs) => limitMs ?? COMPUTE_TUNING.measureLimitS * 1000

// What a unit's check throws once the time is over: no failure of the unit.
const TIME_OVER = new Error('the time limit has passed')

// A timer that can be given up.
function timerAfter(ms) {
  let id
  const passed = new Promise((done) => (id = setTimeout(done, ms)))
  return { passed, cancel: () => clearTimeout(id) }
}

/**
 * Runs `unit(check)` once. → { ms, done, failed }: `done` false when it did not finish within
 * `limitMs` (an asynchronous unit is then left to end by itself; a synchronous one can
 * only be judged once it returns), `failed` the error when it threw. A unit of several parts
 * calls `check()` between them, which throws once the limit has passed and so ends it there.
 */
export async function timeUnit(unit, { clock = () => performance.now(), limitMs, after = timerAfter } = {}) {
  const limit = limitOf(limitMs)
  const t0 = clock()
  const timer = after(limit)
  const check = () => {
    if (clock() - t0 > limit) throw TIME_OVER
  }
  try {
    const finished = await Promise.race([Promise.resolve(unit(check)).then(() => true), timer.passed.then(() => false)])
    const ms = clock() - t0
    return { ms, done: finished && ms <= limit, failed: null }
  } catch (err) {
    return { ms: clock() - t0, done: false, failed: err === TIME_OVER ? null : (err?.message ?? String(err)) }
  } finally {
    timer.cancel()
  }
}

/**
 * Runs the unit of growing sizes while a run of it takes less than `minMs`, so a small
 * unit is not timed by its overhead. `unitAt(size)` → the unit; `sizes` ascending. The limit
 * is for all of them together. → timeUnit's result, with the `size` it is for and the time
 * that was left for it (`limitMs`).
 */
export async function timeGrowing(unitAt, sizes, { minMs = 1000, ...options } = {}) {
  let limitMs = limitOf(options.limitMs),
    result
  for (const size of sizes) {
    result = { ...(await timeUnit(unitAt(size), { ...options, limitMs })), size, limitMs }
    limitMs -= result.ms
    if (!result.done || result.ms >= minMs || limitMs <= 0) break
  }
  return result
}

/**
 * What workers that started together did (`times`, timeUnit's, one from each) → { rate,
 * atMost } in units each second: `units`, those of all of them, by the wall time of the
 * whole (`wallMs`; the longest time where it is not given). So it is the rate the workers
 * reach together, also where they wait for each other, as at one GPU. `parallel`: for a
 * time of one lane alone, how many lanes the step runs, as if none slowed another.
 * A unit over its limit gives no rate, only `atMost`, the rate it stayed under. A unit that
 * failed gives neither (null): the failure says nothing of the speed, so nothing is to be
 * kept.
 */
export function rateOf(times, { units = times.length, parallel = 1, wallMs, limitMs } = {}) {
  if (!times.length || times.some((t) => t.failed != null)) return null
  const perS = (ms) => (parallel * units * 1000) / ms
  if (times.some((t) => !t.done)) return { rate: null, atMost: perS(limitOf(limitMs)) }
  // A clock too coarse to see the unit: at least its smallest step.
  return { rate: perS(Math.max(wallMs ?? Math.max(...times.map((t) => t.ms)), 0.1)), atMost: null }
}

/**
 * The rates of a step whose check of its first units runs them on both processors, from what
 * the run makes anyway. `checks`: the checked units, [{ units, gpuMs, cpuMs }], `cpuMs` the
 * time of one worker; `answers`: what the GPU answered after the check, [{ units, at }] in
 * the order it came; `lanes`: the workers that the CPU rate is counted for. → { gpu, cpu } of
 * rateOf, or null until the checked units took `minMs` on a worker, and `minAnswers` answers
 * followed the first one over `minSpanMs` or longer.
 *
 * The CPU's rate is that of one worker times `lanes`, as if none slowed another. The GPU
 * works on many units at once: its rate is what it answered after the first answer by the
 * time from that one to the last, or that of the checked units alone where that is more. A
 * browser can hand answers over in bunches (Firefox, ten times a second): a bunch within one
 * tick would read as a rate far too high, and a span of several ticks averages it out.
 */
export function rateOfChecks({ checks, answers, lanes, minMs, minAnswers, minSpanMs }) {
  const sum = (list, key) => list.reduce((a, x) => a + x[key], 0)
  const cpuMs = sum(checks, 'cpuMs')
  const span = answers.length > minAnswers ? answers.at(-1).at - answers[0].at : 0
  if (!(cpuMs >= minMs && span > 0 && span >= minSpanMs)) return null
  const took = (ms) => [{ ms, done: true, failed: null }]
  const units = sum(checks, 'units')
  const cpu = rateOf(took(cpuMs), { units, parallel: lanes })
  const alone = rateOf(took(sum(checks, 'gpuMs')), { units })
  const flow = rateOf(took(span), { units: sum(answers.slice(1), 'units') })
  return { gpu: flow.rate > alone.rate ? flow : alone, cpu }
}

/** { gpu, cpu } of rateOf → the machine profile's entry of a step. `failed` = { gpu }: why
 *  the GPU could not do its unit. */
export function rateEntry({ gpu, cpu, failed = null }) {
  const rateOr = (r) => (r?.rate > 0 ? r.rate : null) // 0: nothing was measured
  const atMost = {}
  if (gpu?.atMost) atMost.gpu = gpu.atMost
  if (cpu?.atMost) atMost.cpu = cpu.atMost
  return {
    gpu: rateOr(gpu),
    cpu: rateOr(cpu),
    ...(Object.keys(atMost).length && { atMost }),
    ...(failed && { failed }),
  }
}
