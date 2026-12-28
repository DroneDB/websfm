import { describe, it, expect } from 'vitest'
import { rateEntry, rateOf, rateOfChecks, timeGrowing, timeUnit } from './rateProbe.js'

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

  it('grows the unit until it takes long enough to be timed', async () => {
    const t = fakeTime()
    const got = await timeGrowing((side) => () => t.advance((side * side) / 1000), [128, 256, 512, 1024, 2048], {
      ...t.options,
      limitMs: 10_000,
      minMs: 200,
    })
    expect(got).toMatchObject({ size: 512, done: true })
  })
})

// A run's check of its first units on both processors. A checked unit of 1,000,000 took one
// worker 200 ms and the GPU 10 ms, and the CPU has 8 workers: 8 × 5,000,000 = 40,000,000 units
// a second against 100,000,000.
describe('rateOfChecks', () => {
  const checked = { units: 1e6, gpuMs: 10, cpuMs: 200 }
  const answered = (...times) => times.map((at) => ({ units: 1e6, at }))
  it.each([
    ['the CPU as its workers together, the GPU by its checked unit', [checked], [], 1e8],
    // Three answers in 15 ms after the first.
    ['the GPU by the flow of its answers, many at once', [checked], answered(0, 5, 10, 15), 2e8],
    ['the checked unit where the answers came slower than that', [checked], answered(0, 500, 1000), 1e8],
    ['the checked unit where one answer followed the first', [checked], answered(0, 1), 1e8],
    ['both checked units, where one was too short to count alone', [checked, { ...checked, cpuMs: 40 }], [], 1e8],
  ])('takes %s', (_, checks, answers, gpu) => {
    const units = checks.reduce((a, c) => a + c.units, 0)
    const cpuMs = checks.reduce((a, c) => a + c.cpuMs, 0)
    const got = rateOfChecks({ checks, answers, lanes: 8, minMs: 100 })
    expect([got.gpu.rate, got.cpu.rate]).toEqual([gpu, (8 * units * 1000) / cpuMs])
  })

  it('gives nothing until the checked units took long enough on a worker', () => {
    const of = (cpuMs) => rateOfChecks({ checks: [{ ...checked, cpuMs }], answers: [], lanes: 8, minMs: 100 })
    expect([of(99), of(100) && 'rates']).toEqual([null, 'rates'])
  })
})
