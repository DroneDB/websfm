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
const SMALLER = { unitCost: { gpu: 1, cpu: 6e5 } }
const LARGE = { unitCost: { gpu: 1, cpu: 5e6 } }
const kept = () => JSON.parse(at.kept.get(KEY) ?? 'null')?.rates.texture ?? null

/** A step planned with `rates` as what it measures (an error: thrown). */
async function plan({ work, rates = null, useGpu = true, engine = 'e1', architecture = 'a' } = {}) {
  at.adapter = { info: { vendor: 'v', architecture } }
  const measure = vi.fn(async () => {
    if (rates instanceof Error) throw rates
    return rates
  })
  const options = { engine, useGpu, measure, log: () => {}, source: 'Products' }
  return { got: await planStep('texture', { ...WORK, ...work }, options), measure }
}

beforeEach(() => {
  at.kept.clear()
  _resetFlagsForTests()
})

describe('planStep', () => {
  const cpuFaster = { gpu: 4, cpu: 100 }
  const nearly = { gpu: 100, cpu: 150 } // (inside the margin; for SMALLER the CPU makes 250)
  it.each([
    // [name, the runs before (each one's plan), this run, its decision, whether it measures]
    ['nothing kept: measures, and follows it at once', [], { rates: cpuFaster }, [CPU, REASONS.cpuFaster], true],
    ['the next run follows what was kept', [{ rates: cpuFaster }], {}, [CPU, REASONS.cpuFaster], false],
    [
      'kept from a mesh far from this one: measures again',
      [{ rates: cpuFaster }],
      { work: LARGE, rates: { gpu: 4, cpu: 1 } },
      [GPU, REASONS.gpuFaster],
      true,
    ],
    [
      'kept by another build: measures again',
      [{ rates: cpuFaster }],
      { engine: 'e2', rates: { gpu: 4, cpu: 1 } },
      [GPU, REASONS.gpuFaster],
      true,
    ],
    [
      'two sizes in turn: each measured once',
      [{ rates: cpuFaster }, { work: LARGE, rates: { gpu: 4, cpu: 1 } }],
      {},
      [CPU, REASONS.cpuFaster],
      false,
    ],
    [
      'another build, a GPU a little faster: stays on what was chosen',
      [{ rates: cpuFaster }],
      { engine: 'e2', rates: { gpu: 120, cpu: 100 } },
      [CPU, REASONS.withinMargin],
      true,
    ],
    [
      'a run on another adapter between the two: the first one keeps what was chosen',
      [{ rates: cpuFaster }, { architecture: 'b', rates: { gpu: 120, cpu: 100 } }],
      { rates: { gpu: 120, cpu: 100 } },
      [CPU, REASONS.withinMargin],
      true,
    ],
    [
      'a smaller mesh measured since, with another choice: keeps its own',
      [{ rates: nearly }, { engine: 'e2', work: SMALLER, rates: { gpu: 100, cpu: 250 } }],
      { engine: 'e2' },
      [GPU, REASONS.withinMargin],
      false,
    ],
    [
      'the same size measured with fewer workers since, with another choice: keeps its own',
      [{ rates: nearly }, { work: { workers: 5 }, rates: { gpu: 100, cpu: 250 } }],
      {},
      [GPU, REASONS.withinMargin],
      false,
    ],
    [
      'chosen by the rates of a larger mesh: stays on it when measured itself',
      [{ rates: nearly }, { work: SMALLER }],
      { engine: 'e2', work: SMALLER, rates: { gpu: 165, cpu: 100 } },
      [CPU, REASONS.withinMargin],
      true,
    ],
    [
      'the same on another adapter: nothing was chosen there',
      [{ rates: cpuFaster, architecture: 'b' }],
      { rates: { gpu: 120, cpu: 100 } },
      [GPU, REASONS.gpuFaster],
      true,
    ],
    [
      'a run too small to measure: the GPU, whatever is kept',
      [{ rates: cpuFaster }],
      { work: { slowGpuRate: 1e3 } },
      [GPU, REASONS.smallRun],
      false,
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

  it.each([
    ['passed its time limit', { gpu: null, cpu: 9, atMost: { gpu: 0.1 } }, REASONS.onlyRate],
    ['failed', { gpu: null, cpu: null, failed: { gpu: 'no memory' } }, REASONS.gpuFailed],
  ])('leaves a GPU that %s, for this session and for such work only', async (_, rates, reason) => {
    const engine = `session ${reason}` // (what an earlier test's session found does not count)
    expect((await plan({ rates, engine })).got).toMatchObject({ backend: CPU, reason })
    expect(kept()).toBe(null)
    const again = await plan({ engine })
    expect(again.got).toMatchObject({ backend: CPU, reason })
    expect(again.measure).not.toHaveBeenCalled()
    expect((await plan({ engine, work: LARGE })).measure).toHaveBeenCalledTimes(1)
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
