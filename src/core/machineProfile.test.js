import { describe, it, expect } from 'vitest'
import { chosenFor, profileKey, readProfile, withChosen, withRates } from './machineProfile.js'

const PARTS = { vendor: 'v', architecture: 'a', browser: 'b1', engine: 'e1' }
const KEY = profileKey(PARTS)
const stored = withRates(null, KEY, 'texture', { gpu: 10, cpu: null, atMost: { cpu: 0.1 } }, '2030-01-01')

describe('machine profile', () => {
  it('keeps the rates of each step and method apart, under one key', () => {
    const full = withRates(stored, KEY, 'depth-full', { gpu: 2, cpu: 1 }, '2030-01-02')
    const fast = withRates(full, KEY, 'depth-fast', { gpu: 20, cpu: 9 }, '2030-01-03')
    expect(fast.rates).toEqual({
      'texture': stored.rates.texture,
      'depth-full': { gpu: 2, cpu: 1 },
      'depth-fast': { gpu: 20, cpu: 9 },
    })
    expect(readProfile(JSON.stringify(fast), KEY)).toEqual({ profile: fast, broken: false })
  })

  it('keeps what the rates were measured with', () => {
    const p = withRates(stored, KEY, 'texture', { gpu: 2, cpu: 1 }, '2030-01-02', {
      workers: 7,
      unitCost: { gpu: 1, cpu: 5e4 },
      units: 9,
    })
    expect(p.rates.texture).toEqual({ gpu: 2, cpu: 1, workers: 7, unitCost: { gpu: 1, cpu: 5e4 } })
    expect(readProfile(JSON.stringify(p), KEY).profile).toEqual(p)
  })

  it('keeps an entry for each size of work and number of workers, the newest first', () => {
    const work = (cpu, workers = 8) => ({ workers, unitCost: { gpu: 1, cpu } })
    const measured = [
      [1, work(1e5)],
      [2, work(1e6)],
      [3, work(1.5e5)], // in place of the first
      [4, work(1e6, 3)],
    ]
    const p = measured.reduce((q, [gpu, w]) => withRates(q, KEY, 'texture', { gpu, cpu: 1 }, '2030-01-01', w), null)
    const { others, ...newest } = p.rates.texture
    expect([newest, ...others].map((e) => e.gpu)).toEqual([4, 3, 2])
    expect(others.every((e) => !e.others)).toBe(true)
    expect(readProfile(JSON.stringify(p), KEY).profile).toEqual(p)
  })

  it.each([
    ['another adapter', { vendor: 'w' }],
    ['another architecture', { architecture: 'z' }],
    ['another browser version', { browser: 'b2' }],
    ['another engine build', { engine: 'e2' }],
  ])('does not use the values measured with %s', (_, change) => {
    const key = profileKey({ ...PARTS, ...change })
    expect(readProfile(JSON.stringify(stored), key)).toEqual({ profile: null, broken: false })
    expect(withRates(stored, key, 'match', { gpu: 1, cpu: 1 }).rates).toEqual({ match: { gpu: 1, cpu: 1 } })
  })

  describe('what was chosen', () => {
    const work = (cpu, workers = 8) => ({ workers, unitCost: { gpu: 1, cpu } })
    const choose = (...works) => works.reduce((p, [backend, w]) => withChosen(p, 'texture', backend, w), stored)

    it.each([
      ['another browser version and build', { browser: 'b2', engine: 'e2' }, ['webgpu', 'wasm']],
      ['another adapter', { vendor: 'w' }, [null, null]],
    ])('stays, without the rates, with %s', (_, change, found) => {
      const key = profileKey({ ...PARTS, ...change })
      const { profile } = readProfile(JSON.stringify(choose(['webgpu', work(1e5)], ['wasm', work(1.1e5)])), key)
      expect(profile.rates).toEqual({})
      const of = (p) => [1e5, 1.1e5].map((cpu) => chosenFor(p, 'texture', work(cpu)))
      expect(of(profile)).toEqual(found)
      // Back on the first one, after a measurement and a choice under the other key.
      const other = withChosen(withRates(profile, key, 'match', { gpu: 1, cpu: 1 }), 'match', 'wasm', work(1))
      expect(of(readProfile(JSON.stringify(other), KEY).profile)).toEqual(['webgpu', 'wasm'])
    })

    it.each([
      ['its own, beside a newer one like it', [1e5, 8], 'webgpu'],
      ['its own with this number of workers', [2e5, 5], 'wasm'],
      ['the newest of its size for another number of workers', [2e5, 3], 'wasm'],
      ['the nearest in size', [1.15e5, 8], 'wasm'],
      ['none for a work far from all', [1e6, 8], null],
    ])('is found for a work: %s', (_, [cpu, workers], backend) => {
      const p = choose(
        ['wasm', work(1e5)],
        ['webgpu', work(1e5)], // in place of the first
        ['webgpu', work(2e5)],
        ['wasm', work(2e5, 5)],
        ['wasm', work(1.1e5)],
      )
      expect(chosenFor(p, 'texture', work(cpu, workers))).toBe(backend)
    })

    it('drops the works not run for longest', () => {
      const p = choose(...Array.from({ length: 65 }, (_, i) => ['wasm', work(3 ** i)]))
      expect([0, 1].map((i) => chosenFor(p, 'texture', work(3 ** i, 8)))).toEqual([null, 'wasm'])
    })
  })

  it.each([
    ['text that is not JSON', '{"key":'],
    ['another shape', '[1]'],
    ['no rates', JSON.stringify({ key: KEY })],
    ['a rate that is not a speed', JSON.stringify({ key: KEY, rates: { texture: { gpu: 0, cpu: 1 } } })],
    ['a choice that is no list', JSON.stringify({ key: KEY, rates: {}, chosen: { 'v|a': { texture: 'wasm' } } })],
    ['no number of workers', JSON.stringify({ key: KEY, rates: { texture: { gpu: 1, cpu: 1, workers: '8' } } })],
  ])('names %s broken', (_, text) => {
    expect(readProfile(text, KEY)).toEqual({ profile: null, broken: true })
  })

  it('has none where nothing is kept', () => {
    expect(readProfile(null, KEY)).toEqual({ profile: null, broken: false })
  })
})
