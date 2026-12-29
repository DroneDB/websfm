import { describe, it, expect } from 'vitest'
import { rateEntry, rateOf, rateOfChecks, timeSizes, timeUnit } from './rateProbe.js'

// A clock the units move themselves, and a time limit that passes only when a unit moved
// the clock past it (or never ends).
function fakeTime() {
  let now = 0
  const timers = []
  const advance = (ms) => {
    now += ms
    for (const t of timers.splice(0)) now >= t.at ? t.done() : timers.push(t)
  }
  const after = (ms) => {
    let done
    const passed = new Promise((ok) => (done = ok))
    timers.push({ at: now + ms, done })
    return { passed, cancel: () => {} }
  }
  return { advance, options: { clock: () => now, after, limitMs: 1000 } }
}

describe('timeUnit', () => {
  it.each([
    ['a unit within the limit', (t) => () => t.advance(40), { ms: 40, done: true, failed: null }],
    ['a unit over the limit', (t) => () => t.advance(1500), { ms: 1500, done: false, failed: null }],
    [
      'a unit that does not end',
      (t) => () => {
        queueMicrotask(() => t.advance(1000))
        return new Promise(() => {})
      },
      { ms: 1000, done: false },
    ],
    [
      'a unit that throws',
      () => () => {
        throw new Error('no device')
      },
      { done: false, failed: 'no device' },
    ],
  ])('%s', async (_, unit, expected) => {
    const t = fakeTime()
    expect(await timeUnit(unit(t), t.options)).toMatchObject(expected)
  })
})

describe('rates', () => {
  const done = (ms) => ({ ms, done: true, failed: null })
  const late = { ms: 2000, done: false, failed: null }
  it.each([
    // Three workers at one GPU that takes 10 ms for each: the last waits for the others.
    ['the units of all by the time of the longest', [done(10), done(30), done(20)], {}, { rate: 100, atMost: null }],
    ['by the wall time', [done(10), done(30), done(20)], { units: 6, wallMs: 40 }, { rate: 150, atMost: null }],
    ['one lane, for a step that runs three', [done(20)], { units: 2, parallel: 3 }, { rate: 300, atMost: null }],
    ['only a bound where a unit did not finish', [late, done(20), done(10)], {}, { rate: null, atMost: 3 }],
    ['nothing from a unit that failed', [done(10), { ms: 1, done: false, failed: 'x' }], {}, null],
  ])('%s', (_, times, options, expected) => {
    expect(rateOf(times, { limitMs: 1000, ...options })).toEqual(expected)
  })

  it('gives no rate of 0, which a kept profile cannot hold', () => {
    const none = rateOf([done(10)], { units: 0 })
    expect(rateEntry({ gpu: none, cpu: { rate: null, atMost: 1 } })).toEqual({
      gpu: null,
      cpu: null,
      atMost: { cpu: 1 },
    })
  })
})

// A processor that takes `fixedMs` for each call and then `rate` units a millisecond, its first
// call `startMs` more. Sizes of 1,000 to 256,000 units, and a limit of 10 s.
describe('timeSizes', () => {
  const SIZES = [1, 4, 16, 64, 256].map((k) => ({ size: 1000 * k, units: 1000 * k }))
  const run = async ({ fixedMs = 0, rate, startMs = 0, never, throws }) => {
    const t = fakeTime()
    const calls = []
    const unitAt = (units) => () => {
      calls.push(units / 1000)
      if (throws && calls.length === throws) throw new Error('device lost')
      t.advance((calls.length === 1 ? startMs : 0) + (units === never ? 60_000 : fixedMs + units / rate))
    }
    const got = await timeSizes(unitAt, SIZES, { ...t.options, limitMs: 10_000 })
    return { ...got, calls, speed: got.done ? got.units / got.ms : null }
  }

  it.each([
    // [case, the processor, the calls (thousands of units), the units a millisecond, what did not end]
    // The whole piece is one call of the run: what it takes is what counts.
    ['a fast one: up to the whole', { fixedMs: 5, rate: 1000 }, [1, 1, 4, 16, 64, 256], 256_000 / 261, {}],
    ['a slow one with a fixed cost', { fixedMs: 400, rate: 10 }, [1, 1, 4, 16], 10, {}],
    ['a start of 15 s, which is no part of it', { startMs: 15_000, rate: 10 }, [1, 1, 4, 16], 10, {}],
    // The size after the next is taken, where the time barely grew.
    ['a fixed cost that hides the pixels at first', { fixedMs: 700, rate: 200 }, [1, 1, 4, 64], 200, {}],
    ['a fixed cost that hides them to the end of the time', { fixedMs: 8000, rate: 10 }, [1, 1], null, {}],
    // 8.9 s for the second size, where 7.8 are left.
    ['a second size that does not end', { rate: 0.45 }, [1, 1, 4], null, { units: 4000 }],
    // The next would take twice as long as is left: it is not started.
    ['a first size that takes most of the time', { rate: 0.15 }, [1, 1], null, {}],
    ['a later size that does not end: the two before it count', { rate: 10, never: 16_000 }, [1, 1, 4, 16], 10, {}],
  ])('%s', async (_, processor, calls, speed, cut) => {
    const got = await run(processor)
    expect([got.calls, got.failed]).toEqual([calls, null])
    if (speed) expect(got.speed).toBeCloseTo(speed)
    else expect(got).toMatchObject({ done: false, units: 0, ...cut })
  })

  it.each([
    ['in its first call', 1],
    ['in a timed one', 3],
  ])('tells the error of a call that fails %s', async (_, throws) => {
    expect(await run({ rate: 10, throws })).toMatchObject({ done: false, failed: 'device lost' })
  })
})

// A run's check of its first units on both processors, and the GPU's answers after it. A
// checked unit of 1,000,000 took one worker 200 ms and the GPU 10 ms, and the CPU counts 8
// workers: 40,000,000 units a second against 100,000,000.
describe('rateOfChecks', () => {
  const checked = { units: 1e6, gpuMs: 10, cpuMs: 200 }
  const answered = (...times) => times.map((at) => ({ units: 1e7, at }))
  const rates = ({ checks = [checked], answers }) =>
    rateOfChecks({ checks, answers, lanes: 8, minMs: 100, minAnswers: 3, minSpanMs: 100 })
  it.each([
    // Three answers after the first in 150 ms: 200,000,000 a second.
    ['the GPU by the flow of its answers, many at once', answered(0, 50, 100, 150), 2e8],
    ['the checked unit where the answers came slower than that', answered(0, 500, 1000, 1500), 1e8],
  ])('takes %s', (_, answers, gpu) => {
    const got = rates({ answers })
    expect([got.gpu.rate, got.cpu.rate]).toEqual([gpu, 4e7])
  })

  it('counts the checked units together', () => {
    const got = rates({ checks: [checked, { ...checked, cpuMs: 40 }], answers: answered(0, 500, 1000, 1500) })
    expect([got.gpu.rate, got.cpu.rate]).toEqual([1e8, (8 * 2e6 * 1000) / 240])
  })

  it.each([
    ['the checked unit took too short on a worker', { checks: [{ ...checked, cpuMs: 99 }] }],
    ['too few answers followed the first', { answers: answered(0, 500, 1000) }],
    // A browser that hands answers over in bunches.
    ['the answers came within too short a time', { answers: answered(0, 0, 0, 99) }],
    ['the answers came all at once', { answers: answered(0, 0, 0, 0) }],
  ])('gives nothing where %s', (_, given) => {
    expect(rates({ answers: answered(0, 50, 100, 150), ...given })).toBeNull()
  })
})
