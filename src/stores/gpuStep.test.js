import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { _resetGpuForTests, createGpuRunLimits } from './gpuStep.js'
import { ledger, openStep, reserveFor } from './memory.js'
import { planVram } from '../core/vramPlan.js'
import { _resetFlagsForTests, setTuningOverride } from './tuningOverrides.js'

const MiB = 2 ** 20
const MEASURED = { usableVramBytes: 5000, atLeast: false, uploadBps: 1, readbackBps: 1 }
const at = vi.hoisted(() => ({
  kept: new Map(),
  probes: [],
  caps: [],
  measured: null,
  gpu: null,
  during: null,
  ended: [],
}))
vi.mock('../workers/computeClient.js', () => ({
  isAbort: () => false,
  runSignal: () => undefined,
  endIdleWorkers: (which) => void at.ended.push(which),
  setGpuCaps: (caps) => at.caps.push(caps),
  gpuDescribe: async () => ({ vendor: 'v', architecture: 'a', engine: 'e', bufferBytes: 2, bindingBytes: 1 }),
  gpuProbeVram: async (limits) => {
    at.probes.push(limits)
    await at.during?.()
    return at.measured
  },
}))
vi.mock('../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
}))
vi.mock('../workers/gpu/deviceAdapter.js', async (original) => ({
  ...(await original()),
  requestGpuAdapter: async () => at.gpu && { info: at.gpu },
}))
vi.mock('../utils/systemInfo.js', () => ({ gpuName: async () => null }))

const start = () => createGpuRunLimits({ useGpu: true, log: () => {}, source: 'Dense' })
const limits = async () => (await start()).limits

describe('createGpuRunLimits', () => {
  beforeEach(() => {
    at.kept.clear()
    at.probes.length = at.caps.length = at.ended.length = 0
    Object.assign(at, { measured: MEASURED, gpu: null, during: null })
    _resetFlagsForTests()
    _resetGpuForTests()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('measures the GPU memory once for a computer, without what idle workers hold', async () => {
    expect([(await limits()).vramBytes, (await limits()).vramBytes, at.probes.length]).toEqual([5000, 5000, 1])
    // Only those that hold a device: the others keep what they have loaded.
    expect(at.ended).toEqual([{ gpuOnly: true }])
  })

  // What a step that needs `bytes` plans: smaller tiles, or the CPU.
  const tiles = (bytes) => (limits) =>
    planVram({ tiles: [2, 1], need: (t) => ({ bytes: t * bytes, bufferBytes: 1 }), limits })
  const caches = (bytes) => (limits) =>
    planVram({ items: [2, 1], need: (_, n) => ({ bytes: n * bytes, bufferBytes: 1 }), limits })
  it.each([
    ['smaller tiles', tiles(4000), { usableVramBytes: 9000 }, [2, 1, true], 9000],
    ['the CPU', caches(6000), { usableVramBytes: 9000 }, [0, 1, true], 9000],
    ['smaller tiles, on a card that is as small', tiles(4000), { usableVramBytes: 4500 }, [1, 1, true], 5000],
    ['smaller tiles, where no more is found out', tiles(4000), { usableVramBytes: null }, [1, 1, true], 5000],
    [
      'smaller tiles, on a card that is not full now',
      tiles(4000),
      { usableVramBytes: 6000, atLeast: true },
      [2, 1, true],
      null,
    ],
  ])('measures again, once a session, before a kept size means %s', async (_, make, now, plan, kept) => {
    await limits() // another program held memory then
    at.measured = { ...MEASURED, ...now }
    const run = await start()
    const { tile, items, gpu } = await run.plan(make)
    expect([tile, items, gpu]).toEqual(plan)
    expect([run.limits.vramBytes, (await limits()).vramBytes]).toEqual([kept, kept])
    await (await start()).plan(tiles(1e9))
    expect(at.probes).toHaveLength(2)
  })

  it.each([
    ['fewer items, with the same result', () => {}, caches(4000)],
    [
      'a largest buffer',
      () => {},
      () => planVram({ tiles: [2, 1], need: (t) => ({ bytes: 1, bufferBytes: t }), limits: { bufferBytes: 1 } }),
    ],
    ['a lost device', (run) => run.lost({ at: 1, vramBytes: 4000 }), tiles(4000)],
    ['what the computer’s memory leaves', (run) => run.leave(4000), tiles(4000)],
  ])('does not measure again for %s', async (_, held, make) => {
    await limits()
    const run = await start()
    held(run)
    await run.plan(make)
    expect(at.probes).toHaveLength(1)
  })

  it('gives a GPU in the computer’s memory no more than that leaves', async () => {
    const run = await start()
    run.leave(3000)
    expect(run.limits).toMatchObject({ vramBytes: 3000, inRam: true })
    run.leave(8000)
    expect(run.limits).toMatchObject({ vramBytes: 5000, inRam: false })
  })

  it('plans within no limit where the measurement did not fill the GPU, and keeps that', async () => {
    at.measured = { ...MEASURED, atLeast: true }
    for (let i = 0; i < 2; i++) expect(await limits()).toMatchObject({ vramBytes: null, atLeastBytes: 5000 })
    expect(at.probes).toHaveLength(1)
  })

  it('keeps no measurement that says nothing: the next session measures again', async () => {
    at.measured = { ...MEASURED, usableVramBytes: null }
    expect([(await limits()).vramBytes, (await limits()).vramBytes, at.kept.size]).toEqual([null, null, 0])
    expect(at.probes).toHaveLength(1)
    at.measured = MEASURED
    _resetGpuForTests()
    expect([(await limits()).vramBytes, at.probes.length]).toEqual([5000, 2])
  })

  it('measures in one tab at a time, and takes what another one kept', async () => {
    let last = Promise.resolve()
    const request = (_name, _options, work) => (last = last.then(work))
    vi.stubGlobal('navigator', { locks: { request } })
    const both = await Promise.all([limits(), limits()])
    expect([both.map((l) => l.vramBytes), at.probes.length]).toEqual([[5000, 5000], 1])
  })

  // What the pieces take may be the computer's memory, unless the GPU surely has its own.
  it.each([
    ['nvidia', 'ampere', 8192, 0],
    ['apple', 'metal-3', 2048, 2048],
    ['qualcomm', 'adreno-7xx', 2048, 2048],
    ['amd', 'rdna-3', 2048, 2048],
    ['intel', 'xe-lpg', 2048, 2048],
  ])('measures a GPU of %s (%s) up to %i MiB, %i of them in the ledger', async (vendor, architecture, most, held) => {
    at.gpu = { vendor, architecture }
    const before = ledger.used()
    at.during = () => (at.held = ledger.used() - before)
    await limits()
    expect([at.probes[0].ceilingBytes, at.held]).toEqual([most * MiB, held * MiB])
    expect(ledger.used()).toBe(before)
  })

  it.each([
    ['an integrated GPU', { vendor: 'intel', architecture: 'xe-lpg' }, 300],
    ['one of Apple', { vendor: 'apple', architecture: 'metal-3' }, 300],
    ['a card', { vendor: 'nvidia', architecture: 'ampere' }, 0],
  ])('counts the planned memory of %s in the ledger', async (_, gpu, counted) => {
    at.gpu = gpu
    await limits()
    const step = openStep('depth', {}, { gpu: true })
    const before = ledger.used()
    reserveFor({ step: 'depth', vramBytes: 300 * MiB })
    expect(ledger.used() - before).toBe(counted * MiB)
    step.release()
  })

  it('takes a journal’s limit only where it is the lower one', async () => {
    const run = await start()
    run.keep(9000)
    expect(run.limits.vramBytes).toBe(5000)
  })

  it('keeps a journal’s limit and writes a lower one there, not to the profile', async () => {
    const run = await start()
    const profile = [...at.kept.values()]
    const written = []
    run.keep(3000, (bytes) => written.push(bytes))
    expect(run.limits.vramBytes).toBe(3000)
    run.lost({ at: 1, vramBytes: 1500 })
    run.lost({ at: 2, vramBytes: null })
    expect([run.limits.vramBytes, run.limits.lastLossAt, written]).toEqual([1500, 2, [1500]])
    expect([...at.kept.values()]).toEqual(profile)
  })

  it('takes the debug flags’ limits, and measures nothing beside a set size', async () => {
    setTuningOverride('compute', ['gpuVramMiB'], 1)
    setTuningOverride('compute', ['gpuBufferMiB'], 256)
    expect([(await limits()).vramBytes, at.probes.length]).toEqual([MiB, 0])
    expect(at.caps).toEqual([{ maxBufferSize: 256 * MiB }])
    expect(at.kept.size).toBe(0)
  })
})
