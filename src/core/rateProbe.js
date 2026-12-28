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
 * Runs `unit` again and again until `minMs` have passed, so that a short one is not timed by
 * its overhead. → timeUnit's result over all of them, with how many ended (`units`).
 */
export async function timeRepeated(unit, { minMs = 0, ...options } = {}) {
  const limitMs = limitOf(options.limitMs)
  let ms = 0,
    units = 0
  for (;;) {
    const last = await timeUnit(unit, { ...options, limitMs: limitMs - ms })
    ms += last.ms
    if (!last.done) return { ...last, ms, units }
    units++
    if (ms >= minMs) return { ...last, ms, units }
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

/** { gpu, cpu, both? } of rateOf → the machine profile's entry of a step. `failed` = { gpu }:
 *  why the GPU could not do its unit. */
export function rateEntry({ gpu, cpu, both = null, failed = null }) {
  const atMost = {}
  if (gpu?.atMost) atMost.gpu = gpu.atMost
  if (cpu?.atMost) atMost.cpu = cpu.atMost
  return {
    gpu: gpu?.rate ?? null,
    cpu: cpu?.rate ?? null,
    ...(both && { both: { gpu: both.gpu?.rate ?? null, cpu: both.cpu?.rate ?? null } }),
    ...(Object.keys(atMost).length && { atMost }),
    ...(failed && { failed }),
  }
}

/**
 * The profile entry of a step measured alone: the GPU, the CPU, then both at once, as the
 * two share power, memory and threads (`both: false` for a step whose check of its first
 * unit gives only the two single times). `units` = { gpu, cpu }, each a unit of work.
 * Null when a unit failed.
 */
export async function measureStep(units, { both = true, size = 1, parallel = 1, ...options } = {}) {
  const rate = (t) => rateOf([t], { units: size, parallel, limitMs: options.limitMs })
  const gpu = rate(await timeUnit(units.gpu, options))
  const cpu = rate(await timeUnit(units.cpu, options))
  if (!gpu || !cpu) return null
  let together = null
  // A processor that did not finish alone has no part in a split.
  if (both && gpu.rate && cpu.rate) {
    const [g, c] = await Promise.all([timeUnit(units.gpu, options), timeUnit(units.cpu, options)])
    together = { gpu: rate(g), cpu: rate(c) }
    if (!together.gpu || !together.cpu) return null
  }
  return rateEntry({ gpu, cpu, both: together })
}
