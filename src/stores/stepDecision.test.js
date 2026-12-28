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
const WORK = { units: 100, unitCost: { gpu: 1, cpu: 1e6 }, workers: 8, split: false, keepsChoice: true }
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
  const nearly = { gpu: 100, cpu: 150 } // (inside the margin)
  // Two meshes 1.9 times apart whose rates on the CPU are 10.8 times apart, on a slow GPU.
  const MESH = { unitCost: { gpu: 1, cpu: 1.4e6 } }
  const meshRates = { gpu: 30, cpu: 60.9 }
  const FINE = { unitCost: { gpu: 1, cpu: 2.66e6 } }
  const fineRates = { gpu: 30, cpu: 5.63 }
  it.each([
    // [name, the runs before (each one's plan), this run, its decision, whether it measures]
    ['nothing kept: measures, and follows it at once', [], { rates: cpuFaster }, [CPU, REASONS.cpuFaster], true],
    ['the next run follows what was kept', [{ rates: cpuFaster }], {}, [CPU, REASONS.cpuFaster], false],
    [
      'kept from another mesh: measures this one',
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
      'a mesh made on the CPU, with a finer one measured first on the next build: its own rates count',
      [
        { work: MESH, rates: meshRates },
        { engine: 'e2', work: FINE, rates: fineRates },
      ],
      { engine: 'e2', work: MESH, rates: { gpu: 30, cpu: 40 } },
      [CPU, REASONS.cpuFaster],
      true,
    ],
    [
      'a finer mesh after one made on the CPU: measured itself',
      [{ work: MESH, rates: meshRates }],
      { work: FINE, rates: fineRates },
      [GPU, REASONS.gpuFaster],
      true,
    ],
    [
      'inside the margin beside a mesh made on the CPU: the GPU, nothing is taken from it',
      [{ rates: cpuFaster }],
      { work: { unitCost: { gpu: 1, cpu: 1.01e6 } }, rates: nearly },
      [GPU, REASONS.withinMargin],
      true,
    ],
    [
      'measured on the next builds with 3, 8 and 3 workers: only a clear lead changes it',
      [
        { work: { workers: 3 }, rates: { gpu: 100, cpu: 80 } },
        { engine: 'e2', rates: { gpu: 100, cpu: 330 } },
      ],
      { engine: 'e3', work: { workers: 3 }, rates: { gpu: 100, cpu: 80 } },
      [CPU, REASONS.withinMargin],
      true,
    ],
    [
      'measured with another number of workers: as it was made, not measured again',
      [{ rates: cpuFaster }],
      { work: { workers: 3 } },
      [CPU, REASONS.keptChoice],
      false,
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
  ])('leaves a GPU that %s, for this session, until it is measured on other work', async (_, rates, reason) => {
    const engine = `session ${reason}` // (what an earlier test's session found does not count)
    expect((await plan({ rates, engine })).got).toMatchObject({ backend: CPU, reason })
    expect(kept()).toBe(null)
    const again = await plan({ engine })
    expect(again.got).toMatchObject({ backend: CPU, reason })
    expect(again.measure).not.toHaveBeenCalled()
    // A run too small to be measured has nothing else to go by, also with another mesh.
    const small = { engine, work: { ...LARGE, slowGpuRate: 1e3 } }
    expect((await plan(small)).got).toMatchObject({ backend: CPU, reason })
    // Another mesh is measured, and a GPU that passes is used again.
    expect((await plan({ engine, work: LARGE, rates: { gpu: 9, cpu: 1 } })).measure).toHaveBeenCalledTimes(1)
    expect((await plan(small)).got).toMatchObject({ backend: GPU, reason: REASONS.smallRun })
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
