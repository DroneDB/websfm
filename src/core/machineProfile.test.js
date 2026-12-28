import { describe, it, expect } from 'vitest'
import { profileKey, readProfile, withChosen, withRates } from './machineProfile.js'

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

  it.each([
    ['another browser version and build', { browser: 'b2', engine: 'e2' }, true],
    ['another adapter', { vendor: 'w' }, false],
  ])('keeps what was chosen, not the rates, with %s', (_, change, stays) => {
    const work = (cpu) => ({ unitCost: { gpu: 1, cpu } })
    const chosen = [
      ['wasm', work(1e5)],
      ['webgpu', work(1e6)],
      ['webgpu', work(1.5e5)], // in place of the first
    ].reduce((p, [backend, w]) => withChosen(p, 'texture', backend, w), stored)
    const key = profileKey({ ...PARTS, ...change })
    const { profile } = readProfile(JSON.stringify(chosen), key)
    const texture = [1.5e5, 1e6].map((cpu) => ({ backend: 'webgpu', ...work(cpu) }))
    expect(profile).toEqual(stays ? { key, rates: {}, chosen: { texture } } : null)
    expect(withRates(profile, key, 'match', { gpu: 1, cpu: 1 }).chosen).toEqual(profile?.chosen)
  })

  it.each([
    ['text that is not JSON', '{"key":'],
    ['another shape', '[1]'],
    ['no rates', JSON.stringify({ key: KEY })],
    ['a rate that is not a speed', JSON.stringify({ key: KEY, rates: { texture: { gpu: 0, cpu: 1 } } })],
    ['a choice that is no list', JSON.stringify({ key: KEY, rates: {}, chosen: { texture: 'wasm' } })],
    ['no number of workers', JSON.stringify({ key: KEY, rates: { texture: { gpu: 1, cpu: 1, workers: '8' } } })],
  ])('names %s broken', (_, text) => {
    expect(readProfile(text, KEY)).toEqual({ profile: null, broken: true })
  })

  it('has none where nothing is kept', () => {
    expect(readProfile(null, KEY)).toEqual({ profile: null, broken: false })
  })
})
