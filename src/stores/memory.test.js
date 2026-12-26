import { beforeEach, describe, expect, it } from 'vitest'
import {
  budgetWithin,
  freeMemory,
  holdMemory,
  ledger,
  openStep,
  pageHeld,
  registerHolder,
  releaseMemory,
  reserveFor,
  setMemoryRuntime,
  withMemoryStep,
} from './memory.js'
import { workerNotices } from '../workers/noticeBus.js'
import { useLog } from '../composables/useLog.js'
import { toasts } from '../composables/useToasts.js'
import { msg } from '../core/i18n/msg.js'
import { setTuningOverride } from './tuningOverrides.js'

const GiB = 1024 ** 3
const budget = { memBudgetBytes: 10 * GiB, ramBudgetBytes: 10 * GiB, memCapacityBytes: 10 * GiB }

beforeEach(() => {
  registerHolder('test', () => ({ bytes: 0 }))
  toasts.value.splice(0)
})

describe('a step’s memory', () => {
  it('is reserved while it runs, and released when it fails', async () => {
    const before = ledger.used()
    await expect(
      withMemoryStep('dem', budget, {}, async (step) => {
        expect(ledger.used()).toBe(before + step.ramBytes)
        step.reserve(GiB)
        expect(ledger.used()).toBe(before + GiB)
        for (const bytes of [GiB / 2, 3 * GiB, GiB]) workerNotices.wasm(bytes)
        throw step.refusal(8 * GiB, 'dem')
      }),
    ).rejects.toThrow('DEM did not start: it needs about 8.0 GB of memory and 4.0 GB is available')
    expect(ledger.used()).toBe(before)
    expect(toasts.value.at(-1).kind).toBe('error')
    const lines = useLog().entries.value.map((e) => e.message)
    expect(lines.at(-1)).toBe(
      'Memory: DEM reserved 1.0 GB of the 4.0 GB it may use; the browser gives no measured peak for the tab, ' +
        "the workers' WebAssembly memories alone took 3.0 GB",
    )
  })

  it('leaves out what the open project holds, and a step inside it keeps its allowance', () => {
    registerHolder('test', () => ({ bytes: 7 * GiB, pool: GiB }))
    expect(pageHeld()).toMatchObject({ bytes: 7 * GiB })
    const outer = openStep('match', budget)
    expect(outer.ramBytes).toBe(2 * GiB)
    const inner = openStep('detect', { detector: 'sift', ...budgetWithin(outer.settings) })
    expect(inner.ramBytes).toBe(2 * GiB)
    inner.release()
    outer.release()
  })

  it('is raised to the peak of a step inside it, and to what a worker reports', () => {
    const outer = openStep('match', budget)
    const before = ledger.used() - outer.ramBytes
    outer.reserve(GiB)
    const inner = openStep('detect', budgetWithin(outer.settings))
    expect(inner.reserve(3 * GiB)).toBe(true)
    expect(ledger.used() - before).toBe(3 * GiB)
    inner.release()
    // A worker's plan, for the running step of that name.
    workerNotices.reserve({ step: 'match', bytes: 3.5 * GiB })
    expect(ledger.used() - before).toBe(3.5 * GiB)
    // Past the allowance: said, and nothing reserved. No such step: nothing to hold it to.
    expect(reserveFor({ step: 'match', bytes: 5 * GiB })).toBe(false)
    expect(reserveFor({ step: 'dem', bytes: 5 * GiB })).toBe(true)
    // A smaller part of the run later does not lower the peak.
    outer.reserve(2 * GiB)
    expect(ledger.used() - before).toBe(3.5 * GiB)
    workerNotices.wasm(GiB)
    outer.release()
    expect(ledger.used()).toBe(before)
    // 1 GB of WebAssembly memory is not the most of 3.5: no figure rather than a low one.
    expect(useLog().entries.value.at(-1).message).toMatch(
      /Match Features reserved 3\.5 GB of the 4\.0 GB it may use; the browser gives no measured peak for the tab$/,
    )
  })

  it('does not shrink for work in the background, which takes what a step leaves', () => {
    setMemoryRuntime(() => budget)
    holdMemory('octree', { bytes: 9 * GiB }, { yields: true })
    const step = openStep('dense', budget)
    expect(step.ramBytes).toBe(4 * GiB)
    expect(freeMemory()).toBe(0)
    registerHolder('test', () => ({ bytes: 4 * GiB }))
    expect(freeMemory('octree')).toBe(GiB) // 10 less the tab's own 1, the project's 4 and the step's 4
    step.reserve(2 * GiB)
    expect(freeMemory('octree')).toBe(3 * GiB)
    step.release()
    expect(freeMemory('octree')).toBe(4 * GiB)
    releaseMemory('octree')
    setMemoryRuntime(() => ({}))
  })

  it('says a reduced result before the step goes on', () => {
    const step = openStep('dense', budget, { source: 'Dense' })
    step.reduced(msg('memory.change.fusionStep', { step: 2 }), 5 * GiB)
    expect(useLog().entries.value.at(-1)).toMatchObject({
      level: 'warn',
      message:
        'Dense Cloud: The dense cloud reads one pixel in 2 along each side of the depth maps, so that the step ' +
        'fits in memory: 5.0 GB needed, 4.0 GB available.',
    })
    expect(toasts.value.at(-1).kind).toBe('info')
    step.release()
  })
})

describe('GPU memory where the GPU shares the computer’s', () => {
  it('comes off the steps that hold a device, once for a step inside another', () => {
    setTuningOverride('memory', ['sharedGpuBytes'], GiB)
    // Room beside a step's 4 GB for the GPU memory: neither step gets less.
    const roomy = openStep('mesh', budget)
    const baked = openStep('texture', budgetWithin(roomy.settings), { gpu: true })
    expect([roomy.ramBytes, baked.ramBytes]).toEqual([4 * GiB, 4 * GiB])
    const used = ledger.used()
    baked.reserve(4 * GiB)
    expect(ledger.used()).toBe(used + GiB)
    for (const step of [baked, roomy]) step.release()
    registerHolder('test', () => ({ bytes: 5 * GiB, pool: 0 }))
    const cpu = openStep('mesh', budget)
    const texture = openStep('texture', budgetWithin(cpu.settings), { gpu: true })
    expect([cpu.ramBytes, texture.ramBytes]).toEqual([4 * GiB, 3 * GiB])
    const match = openStep('match', budgetWithin(texture.settings), { gpu: true })
    expect(match.ramBytes).toBe(3 * GiB)
    for (const step of [match, texture, cpu]) step.release()
    setTuningOverride('memory', ['sharedGpuBytes'], undefined)
  })
})
