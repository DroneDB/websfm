import { beforeEach, describe, expect, it, vi } from 'vitest'
import { planStep } from './stepDecision.js'
import { _resetFlagsForTests, setTuningOverride } from './tuningOverrides.js'
import { BOTH, CPU, GPU, REASONS } from '../core/computeDecision.js'

const at = vi.hoisted(() => ({ kept: new Map(), adapter: null }))
vi.mock('../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
  prefRemove: (key) => void at.kept.delete(key),
}))
vi.mock('../workers/gpu/deviceAdapter.js', () => ({ requestGpuAdapter: async () => at.adapter }))

const KEY = 'websfm.compute.machineProfile'
const WORK = { units: 100, unitCost: { gpu: 1, cpu: 1e6 }, workers: 8, equalResults: false, split: false }
const kept = () => JSON.parse(at.kept.get(KEY) ?? 'null')?.rates.texture ?? null

/** A step planned with `rates` as what it measures (an error: thrown). */
async function plan({ work, rates = null, useGpu = true, engine = 'e1' } = {}) {
  const measure = vi.fn(async () => {
    if (rates instanceof Error) throw rates
    return rates
  })
  const options = { engine, useGpu, measure, log: () => {}, source: 'Products' }
  return { got: await planStep('texture', { ...WORK, ...work }, options), measure }
}

beforeEach(() => {
  at.kept.clear()
  at.adapter = { info: { vendor: 'v', architecture: 'a' } }
  _resetFlagsForTests()
})

describe('planStep', () => {
  const cpuFaster = { gpu: 4, cpu: 100 }
  it.each([
    // [name, the runs before (each one's plan), this run, its decision, whether it measures]
    ['nothing kept: measures, and stays where it began', [], { rates: cpuFaster }, [GPU, REASONS.resultsDiffer], true],
    ['the next run follows what was kept', [{ rates: cpuFaster }], {}, [CPU, REASONS.cpuFaster], false],
    [
      'kept from a mesh far from this one: measures again',
      [{ rates: cpuFaster }],
      { work: { unitCost: { gpu: 1, cpu: 5e6 } }, rates: { gpu: 4, cpu: 1 } },
      [GPU, REASONS.gpuFaster],
      true,
    ],
    [
      'kept by another build: measures again',
      [{ rates: cpuFaster }],
      { engine: 'e2', rates: cpuFaster },
      [GPU, REASONS.resultsDiffer],
      true,
    ],
    ['no GPU: the CPU, nothing to compare', [], { useGpu: false }, [CPU, REASONS.noGpu], false],
  ])('%s', async (_, before, run, [backend, reason], measures) => {
    for (const earlier of before) await plan(earlier)
    const { got, measure } = await plan(run)
    expect(got).toMatchObject({ backend, reason })
    expect(measure).toHaveBeenCalledTimes(measures ? 1 : 0)
  })

  it('keeps the rates with the work they were measured on', async () => {
    await plan({ rates: cpuFaster })
    expect(kept()).toEqual({ ...cpuFaster, workers: 8, unitCost: WORK.unitCost })
  })

  it('keeps nothing of a measurement that failed or was cancelled', async () => {
    expect((await plan()).got).toMatchObject({ backend: GPU, probe: true, measured: null })
    await expect(plan({ rates: new Error('cancelled') })).rejects.toThrow('cancelled')
    expect(kept()).toBe(null)
  })

  it('deletes a profile that cannot be read, and measures again', async () => {
    at.kept.set(KEY, '{"key":')
    const { measure } = await plan()
    expect(measure).toHaveBeenCalledTimes(1)
    expect(at.kept.has(KEY)).toBe(false)
  })

  it.each([
    ['gpu', { backend: GPU, gpuShare: null, reason: REASONS.forced }],
    ['cpu', { backend: CPU, gpuShare: null, reason: REASONS.forced }],
    ['both', { backend: BOTH, gpuShare: 0.25, reason: REASONS.forced }],
    ['auto', { backend: GPU, reason: REASONS.noProfile }],
  ])('the flag compute.force.texture = %s', async (value, expected) => {
    setTuningOverride('compute', ['force', 'texture'], value)
    setTuningOverride('compute', ['forceGpuShare'], 0.25)
    const { got, measure } = await plan()
    expect(got).toMatchObject(expected)
    expect(measure).toHaveBeenCalledTimes(value === 'auto' ? 1 : 0)
  })
})
