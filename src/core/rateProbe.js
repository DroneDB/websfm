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
 * The speed of a unit from what its time grows by from one size to a larger one, so that what
 * every call costs whatever its size (uploads, allocations, waits) is no part of it.
 * `unitAt(size)` → the unit; `sizes`: ascending, [{ size, units }], the last one a whole piece
 * of the run's work, whose time counts as it is.
 *
 * The first size runs once more before the others, untimed and outside the limit: that call
 * starts the program on its processor, which the run would otherwise pay at its first unit.
 * The limit holds the timed calls together. They end once a call took `minMs` and its time
 * grew by `minShare` of it or more (below that the fixed cost hides the growth), or before a
 * call that would not fit in the time left.
 *
 * → { done, failed, ms, units, warmMs, samples }: `done`: `units` take `ms`, what the last
 * pair of sizes differ by. Without `done` and `failed` the speed could not be told in the
 * time: `units` and `ms` are those of the call that did not end, 0 where each one did.
 * `samples`: the timed calls that ended, [{ size, units, ms }].
 */
export async function timeSizes(unitAt, sizes, { minMs = 1000, minShare = 0.2, ...options } = {}) {
  const { clock = () => performance.now() } = options
  const samples = []
  let speed = null, // { units, ms }
    cut = { units: 0, ms: 0 }
  const t0 = clock()
  let warmMs = 0
  const result = (failed = null) => ({ done: !failed && !!speed, failed, ...(speed ?? cut), warmMs, samples })
  try {
    await unitAt(sizes[0].size)(() => {})
  } catch (err) {
    return result(err?.message ?? String(err))
  }
  warmMs = clock() - t0
  let left = limitOf(options.limitMs)
  // What a size is expected to take: the time grows on as between the last two. After one
  // size alone nothing says how much of it is fixed: twice its time.
  const expected = ({ units }) => {
    const last = samples.at(-1),
      before = samples.at(-2)
    if (!before) return 2 * (last?.ms ?? 0)
    return last.ms + (Math.max(0, last.ms - before.ms) / (last.units - before.units)) * (units - last.units)
  }
  const fits = (k) => k < sizes.length && expected(sizes[k]) <= left
  for (let k = 0; fits(k);) {
    const { size, units } = sizes[k]
    const t = await timeUnit(unitAt(size), { ...options, limitMs: left })
    if (t.failed != null) return result(t.failed)
    if (!t.done) {
      cut = { units, ms: left }
      break
    }
    const last = samples.at(-1)
    left -= t.ms
    samples.push({ size, units, ms: t.ms })
    if (k === sizes.length - 1) {
      speed = { units, ms: t.ms }
      break
    }
    if (last) {
      // The latest pair says: where the time barely grew, an earlier one was scatter.
      const ms = t.ms - last.ms
      speed = ms > 0 && ms >= minShare * t.ms ? { units: units - last.units, ms } : null
      if (speed && t.ms >= minMs) break
    }
    // Where the time barely grew, a call is mostly its fixed cost: the size after the next
    // shows more of the rest.
    k += last && !speed && fits(k + 2) ? 2 : 1
  }
  return result()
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

/**
 * { gpu, cpu } of rateOf → the machine profile's entry of a step. `failed` = { gpu }: why the
 * GPU could not do its unit. A side may give `late` in place of `atMost`, where its speed
 * could not be told in the time (timeSizes): the units a second that it did not reach on the
 * call that did not end, Infinity where no call was cut short. No time is told from it.
 */
export function rateEntry({ gpu, cpu, failed = null }) {
  const rateOr = (r) => (r?.rate > 0 ? r.rate : null) // 0: nothing was measured
  const bounds = (key) => {
    const of = {}
    if (gpu?.[key]) of.gpu = gpu[key]
    if (cpu?.[key]) of.cpu = cpu[key]
    return Object.keys(of).length ? { [key]: of } : {}
  }
  return {
    gpu: rateOr(gpu),
    cpu: rateOr(cpu),
    ...bounds('atMost'),
    ...bounds('late'),
    ...(failed && { failed }),
  }
}
