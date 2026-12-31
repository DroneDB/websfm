import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseDepthRun, expectedDepthMethod, keepDepthPace } from './depthChoice.js'
import * as workers from '../../workers/computeClient.js'
import { _resetFlagsForTests, setTuningOverride } from '../tuningOverrides.js'
import { CPU, GPU, REASONS } from '../../core/computeDecision.js'
import { timeSizes } from '../../core/rateProbe.js'
import { timeFor } from '../../core/runTimes.js'

const at = vi.hoisted(() => ({ kept: new Map(), adapter: null }))
vi.mock('../../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
  prefRemove: (key) => void at.kept.delete(key),
}))
vi.mock('../../workers/gpu/deviceAdapter.js', () => ({ requestGpuAdapter: async () => at.adapter }))

// 10 maps of 1000 units each.
const work =
  (size = 1000) =>
  () => ({ units: 10_000, maps: 10, workers: 1, equalResults: false, size })
let build = 0

/** A choice with `rates` units a second as what each processor measures, on a whole photo
 *  unless `whole` is false, or 'slow' and only a short one is asked for (null: it gives no
 *  speed, its first call of 100 units not ended in 10 s; 'cut': the same after a call that
 *  ended; an error: it fails). → the choice and what was measured, e.g. 'full gpu'. */
async function choose({
  selected = 'auto',
  useGpu = true,
  rates = {},
  whole = true,
  forTime,
  size,
  engine = `e${build}`,
} = {}) {
  const measured = []
  const measure = async (method, processor, _limitMs, _firstLimitMs, wholeMs = 0) => {
    const side = processor === GPU ? 'gpu' : 'cpu'
    measured.push(`${method} ${side}`)
    const rate = rates[side]
    if (rate instanceof Error) throw rate
    const samples = rate === 'cut' ? [{ width: 8, height: 8, ms: 10 }] : []
    return rate === null || rate === 'cut'
      ? { ms: 10_000, done: false, failed: null, units: 100, samples }
      : { ms: 1000, done: true, failed: null, units: rate, whole: whole === 'slow' ? wholeMs > 2000 : whole }
  }
  const got = await chooseDepthRun({
    selected,
    useGpu,
    info: { engine },
    work: work(size),
    measure,
    forTime,
    log: () => {},
  })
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
    [
      'a GPU none of whose calls ended: Auto takes Fast on the CPU, however slow, for the same reason to the end',
      { rates: { gpu: null, cpu: 5 } },
      ['fast', CPU, REASONS.onlyRate, ['full gpu', 'full cpu', 'fast cpu']],
    ],
    // 100 units in 10 s were not reached: 10 a second.
    [
      'a GPU cut after calls that ended, beside a slower CPU: the GPU',
      { rates: { gpu: 'cut', cpu: 5 } },
      ['full', GPU, REASONS.gpuUntimed, ['full gpu', 'full cpu']],
    ],
    [
      'a CPU past what that GPU did not reach: Fast there',
      { rates: { gpu: 'cut', cpu: 11 } },
      ['fast', CPU, REASONS.onlyRate, ['full gpu', 'full cpu', 'fast cpu']],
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

  it('tells no time from the speed of a crop, and keeps that with the speed', async () => {
    await choose({ rates: { gpu: 100, cpu: 5 }, whole: 'slow' })
    const kept = await choose()
    expect([kept.measured, kept.rates.gpu, kept.decision.estimateS]).toEqual([[], 100, null])
    expect(timeFor(kept.rates, 'gpu', 1000).seconds).toBeNull()
    // Where the time is asked for, the GPU is measured again, on a whole photo that takes long.
    const whole = await choose({ rates: { gpu: 100 }, whole: 'slow', forTime: 1000 })
    expect([whole.measured, timeFor(whole.rates, 'gpu', 1000).seconds]).toEqual([['full gpu'], 10])
    expect((await choose({ forTime: 1000 })).measured).toEqual([])
  })

  it('takes the speed of a run in place of the timing before it, and leaves the other processor', async () => {
    const timed = await choose({ rates: { gpu: 100, cpu: 5 }, whole: false })
    keepDepthPace(timed, { gpu: true, rate: 250 }, work()())
    const { rates, measured } = await choose({ forTime: 4000 })
    expect([rates.gpu, rates.cpu, rates.crop, measured]).toEqual([250, 5, { cpu: true }, []])
  })

  // Maps of 250 pixels were timed: those of 4000 are 16 times as large, those of 1000 four times.
  it('times a photo again where only far smaller maps were timed', async () => {
    await choose({ rates: { gpu: 100 }, size: 250 })
    expect(await choose({ size: 1000 })).toMatchObject({ measured: [], rates: { gpu: 100 } })
    const known = await chooseDepthRun({ useGpu: true, info: { engine: `e${build}` }, work: work(4000), log: () => {} })
    expect([known.decision.estimateS, timeFor(known.rates, 'gpu', 1000).seconds]).toEqual([null, null])
    const again = await choose({ rates: { gpu: 200 }, size: 1000, forTime: 4000 })
    expect([again.measured, timeFor(again.rates, 'gpu', 1000).seconds]).toEqual([['full gpu'], 5])
  })

  it('knows the GPU from a run with another number of CPU workers, and not the CPU', async () => {
    await choose({ rates: { gpu: 100, cpu: 5 } })
    const fewer = () => ({ ...work()(), workers: 3 })
    const measure = vi.fn(async () => ({ ms: 1000, done: true, failed: null, units: 7, whole: true }))
    const got = await chooseDepthRun({
      useGpu: true,
      info: { engine: `e${build}` },
      work: fewer,
      measure,
      log: () => {},
    })
    // As slow a GPU has the CPU timed beside it.
    expect(measure.mock.calls.map(([, processor]) => processor)).toEqual([CPU])
    expect([got.backend, got.rates.gpu, got.rates.cpu]).toEqual([GPU, 100, 21])
  })

  it('leaves what the session knows of the other processor, as the speed of a run is kept', async () => {
    const failed = await choose({ selected: 'full', rates: { gpu: new Error('lost'), cpu: 5 } })
    keepDepthPace(failed, { gpu: false, rate: 8 }, work()())
    const { rates, measured } = await choose({ selected: 'full', rates: { gpu: 1000 } })
    expect([rates.cpu, !!rates.failed.gpu, measured]).toEqual([8, true, []])
    // Another session times the GPU anew, and has the speed of the run.
    const kept = [...at.kept.values()].join()
    expect([kept.includes('"cpu":8'), kept.includes('failed')]).toEqual([true, false])
  })

  // A weak GPU, by the measurement itself: its first call takes more than half the time limit,
  // and the next one more than the second that ends the sizes.
  it('weighs the CPU against a GPU that a single call was timed on', async () => {
    let now = 0
    const timers = []
    const clock = {
      clock: () => now,
      after: (ms) => {
        let done
        const passed = new Promise((ok) => (done = ok))
        timers.push({ at: now + ms, done })
        return { passed, cancel: () => {} }
      },
    }
    // Units a millisecond, and the start of the first call. A map is 1000 units.
    const processors = { [GPU]: { rate: 0.001, startMs: 6000 }, [CPU]: { rate: 0.01, startMs: 0 } }
    const measure = (method, processor, limitMs) => {
      const { rate, startMs } = processors[processor]
      let calls = 0
      const unitAt = (units) => () => {
        now += (calls++ ? 0 : startMs) + units / rate
        for (const t of timers.splice(0)) now >= t.at ? t.done() : timers.push(t)
      }
      const sizes = [7, 28, 112].map((units) => ({ size: units, units }))
      // The samples are the worker's to word for the log.
      return timeSizes(unitAt, sizes, { ...clock, limitMs }).then((got) => ({ ...got, samples: [] }))
    }
    const got = await chooseDepthRun({
      useGpu: true,
      info: { engine: `e${build}` },
      work: work(),
      measure,
      log: () => {},
    })
    expect([got.method, got.backend, got.reason]).toEqual(['fast', CPU, REASONS.cpuFaster])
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
