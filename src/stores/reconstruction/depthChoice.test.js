import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseDepthRun, expectedDepthMethod } from './depthChoice.js'
import * as workers from '../../workers/computeClient.js'
import { _resetFlagsForTests, setTuningOverride } from '../tuningOverrides.js'
import { CPU, GPU, REASONS } from '../../core/computeDecision.js'

const at = vi.hoisted(() => ({ kept: new Map(), adapter: null }))
vi.mock('../../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
  prefRemove: (key) => void at.kept.delete(key),
}))
vi.mock('../../workers/gpu/deviceAdapter.js', () => ({ requestGpuAdapter: async () => at.adapter }))

// 10 maps of 1000 units each.
const work = () => ({ units: 10_000, maps: 10, workers: 1, equalResults: false })
let build = 0

/** A choice with `rates` units a second as what each processor measures (null: it gives no
 *  speed, its call of 100 units not ended in 10 s; 'none': no call of it was cut short; an
 *  error: it fails). → the choice and what was measured, e.g.
 *  'full gpu'. */
async function choose({ selected = 'auto', useGpu = true, rates = {}, engine = `e${build}` } = {}) {
  const measured = []
  const measure = async (method, processor) => {
    const side = processor === GPU ? 'gpu' : 'cpu'
    measured.push(`${method} ${side}`)
    const rate = rates[side]
    if (rate instanceof Error) throw rate
    if (rate === 'none') return { ms: 0, done: false, failed: null, units: 0 }
    return rate === null
      ? { ms: 10_000, done: false, failed: null, units: 100 }
      : { ms: 1000, done: true, failed: null, units: rate }
  }
  const got = await chooseDepthRun({ selected, useGpu, info: { engine }, work, measure, log: () => {} })
  return { ...got, measured }
}

beforeEach(() => {
  at.kept.clear()
  build++
  at.adapter = { info: { vendor: 'v', architecture: 'a' } }
  _resetFlagsForTests()
})

describe('chooseDepthRun', () => {
  it.each([
    // [case, what is asked, method, processor, reason, what is measured]
    [
      'a GPU that is certain to win: the CPU is not measured',
      { rates: { gpu: 1000 } },
      ['full', GPU, REASONS.gpuFaster, ['full gpu']],
    ],
    [
      'a slow GPU that still wins',
      { rates: { gpu: 100, cpu: 10 } },
      ['full', GPU, REASONS.gpuFaster, ['full gpu', 'full cpu']],
    ],
    [
      'a CPU faster than the GPU: Auto takes Fast there',
      { rates: { gpu: 100, cpu: 200 } },
      ['fast', CPU, REASONS.cpuFaster, ['full gpu', 'full cpu', 'fast cpu']],
    ],
    [
      'Full chosen stays Full where the CPU wins',
      { selected: 'full', rates: { gpu: 100, cpu: 200 } },
      ['full', CPU, REASONS.cpuFaster, ['full gpu', 'full cpu']],
    ],
    [
      'no GPU: Fast, and only its speed',
      { useGpu: false, rates: { cpu: 5 } },
      ['fast', CPU, REASONS.noGpu, ['fast cpu']],
    ],
    [
      'no GPU, Full chosen',
      { selected: 'full', useGpu: false, rates: { cpu: 5 } },
      ['full', CPU, REASONS.noGpu, ['full cpu']],
    ],
    // 100 units in 10 s were not reached: 10 a second.
    [
      'a slow GPU without a speed beside a slow CPU: the GPU',
      { rates: { gpu: null, cpu: 40 } },
      ['full', GPU, REASONS.gpuUntimed, ['full gpu', 'full cpu']],
    ],
    [
      'a CPU far past what the GPU did not reach: Auto takes Fast there, for the same reason to the end',
      { rates: { gpu: null, cpu: 50 } },
      ['fast', CPU, REASONS.onlyRate, ['full gpu', 'full cpu', 'fast cpu']],
    ],
    [
      'a GPU with no call cut short: the CPU cannot be weighed against it, and is not measured',
      { rates: { gpu: 'none', cpu: 1000 } },
      ['full', GPU, REASONS.gpuUntimed, ['full gpu']],
    ],
    [
      'a CPU without a speed beside a slow GPU: the GPU',
      { rates: { gpu: 100, cpu: null } },
      ['full', GPU, REASONS.onlyRate, ['full gpu', 'full cpu']],
    ],
    [
      'a GPU that fails: Auto takes Fast on the CPU, not Full there',
      { rates: { gpu: new Error('no device'), cpu: 5 } },
      ['fast', CPU, REASONS.gpuFailed, ['full gpu', 'fast cpu']],
    ],
    [
      'Full chosen on a GPU that fails',
      { selected: 'full', rates: { gpu: new Error('no device'), cpu: 5 } },
      ['full', CPU, REASONS.gpuFailed, ['full gpu', 'full cpu']],
    ],
    [
      'a CPU that fails beside a slow GPU: the GPU',
      { rates: { gpu: 100, cpu: new Error('no threads') } },
      ['full', GPU, REASONS.gpuFaster, ['full gpu', 'full cpu']],
    ],
  ])('%s', async (_, asked, [method, backend, reason, measured]) => {
    const got = await choose(asked)
    expect([got.method, got.backend, got.reason, got.measured]).toEqual([method, backend, reason, measured])
  })

  it('measures each build once, the two methods apart, and reads only without a measure', async () => {
    const nothing = await chooseDepthRun({ useGpu: true, info: { engine: `e${build}` }, work, log: () => {} })
    expect([nothing.method, nothing.backend, nothing.rates]).toEqual(['full', GPU, null])
    await choose({ rates: { gpu: 100, cpu: 200 } })
    expect((await choose()).measured).toEqual([])
    expect((await choose({ selected: 'fast', rates: { gpu: 100 } })).measured).toEqual(['fast gpu'])
    expect((await choose({ engine: 'another', rates: { gpu: 1000 } })).measured).toEqual(['full gpu'])
  })

  it('knows a GPU that failed for the rest of the session, and does not keep it', async () => {
    const failing = { gpu: new Error('no device'), cpu: 5 }
    await choose({ rates: failing })
    const again = await choose()
    expect([again.method, again.backend, again.measured]).toEqual(['fast', CPU, []])
    expect([...at.kept.values()].join()).not.toContain('no device')
  })

  it.each(['auto', 'full'])('does not know a GPU from what the CPU did while it was off: %s', async (selected) => {
    // The Full method's speed on the CPU, from a run with the GPU turned off.
    await choose({ selected: 'full', useGpu: false, rates: { cpu: 5 } })
    const ask = { selected, useGpu: true, info: { engine: `e${build}` }, work, log: () => {} }
    const read = await chooseDepthRun(ask)
    expect([read.method, read.backend, read.reason]).toEqual(['full', GPU, REASONS.noProfile])
    expect((await choose({ selected, rates: { gpu: 1000 } })).measured).toEqual(['full gpu'])
  })

  it.each([
    ['photos that fit', 2000, 'full'],
    ['photos that fit in no tile', 8, 'fast'],
  ])('expects before the run what Auto takes for the memory of the GPU: %s', async (_, mib, method) => {
    const spies = [
      vi.spyOn(workers, 'depthBackend').mockResolvedValue({ gpu: true, engine: `e${build}` }),
      vi.spyOn(workers, 'gpuDescribe').mockResolvedValue({ vendor: 'v', architecture: 'a', engine: `e${build}` }),
      vi.spyOn(workers, 'gpuProbeVram'),
    ]
    const ask = { useGpu: true, sizes: [{ width: 4000, height: 3000 }], settings: { quality: 'medium' } }
    // Nothing is measured for it.
    expect(await expectedDepthMethod(ask)).toBe('full')
    setTuningOverride('compute', ['gpuVramMiB'], mib)
    expect(await expectedDepthMethod(ask)).toBe(method)
    expect(workers.gpuProbeVram).not.toHaveBeenCalled()
    for (const spy of spies) spy.mockRestore()
  })

  it('tells no time and no bound where a processor gave no speed, and keeps that for the session', async () => {
    const got = await choose({ useGpu: false, rates: { cpu: null } })
    expect([got.rates.cpu, got.rates.atMost, got.decision.estimateS, got.decision.atLeast]).toEqual([
      null,
      undefined,
      null,
      false,
    ])
    expect((await choose({ useGpu: false })).measured).toEqual([])
    expect([...at.kept.values()].join()).not.toContain('late')
  })

  it.each([
    ['depthFull', 'gpu', { useGpu: true }, ['full', GPU]],
    ['depthFull', 'cpu', { selected: 'full' }, ['full', CPU]],
    ['depthFast', 'cpu', { selected: 'fast' }, ['fast', CPU]],
  ])('follows compute.force.%s = %s', async (flag, value, asked, expected) => {
    setTuningOverride('compute', ['force', flag], value)
    const got = await choose({ ...asked, rates: { gpu: 1000, cpu: 1 } })
    expect([got.method, got.backend]).toEqual(expected)
  })
})
