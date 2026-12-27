import { describe, it, expect } from 'vitest'
import { measureStep, rateOf, timeGrowing, timeRepeated, timeUnit } from './rateProbe.js'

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

describe('timeRepeated', () => {
  it.each([
    ['a short unit until it can be timed', 40, { ms: 120, done: true, units: 3 }],
    ['a long unit once', 300, { ms: 300, done: true, units: 1 }],
    ['a unit over the limit', 1500, { ms: 1500, done: false, units: 0 }],
  ])('%s', async (_, unitMs, expected) => {
    const t = fakeTime()
    expect(await timeRepeated(() => t.advance(unitMs), { ...t.options, minMs: 100 })).toMatchObject(expected)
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

  it('measures each processor alone, then both at once', async () => {
    const t = fakeTime()
    let running = 0
    // Alone 10 and 100 ms; a unit that starts while the other runs takes twice as long.
    const unit = (ms) => async () => {
      const shared = running++ > 0 ? 2 : 1
      await null
      t.advance(ms * shared)
      running--
    }
    const entry = await measureStep({ gpu: unit(10), cpu: unit(100) }, t.options)
    expect(entry.gpu).toBe(100)
    expect(entry.cpu).toBe(10)
    expect(entry.both.gpu).toBeGreaterThan(0)
    expect(entry.both.cpu).toBeLessThan(entry.cpu)
  })

  it('gives a processor over its limit no rate and no part in a split', async () => {
    const t = fakeTime()
    const entry = await measureStep({ gpu: () => t.advance(10), cpu: () => t.advance(5000) }, t.options)
    expect(entry).toEqual({ gpu: 100, cpu: null, atMost: { cpu: 1 } })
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
