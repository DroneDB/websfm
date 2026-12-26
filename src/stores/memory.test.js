import { beforeEach, describe, expect, it } from 'vitest'
import { ledger, openStep, pageHeld, registerHolder, budgetWithin, withMemoryStep } from './memory.js'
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
        throw step.refusal(8 * GiB, 'dem')
      }),
    ).rejects.toThrow('DEM did not start: it needs about 8.0 GB of memory and 4.0 GB is available')
    expect(ledger.used()).toBe(before)
    expect(toasts.value.at(-1).kind).toBe('error')
    const lines = useLog().entries.value.map((e) => e.message)
    expect(lines.at(-1)).toMatch(/^Memory: DEM reserved 1\.0 GB of the 4\.0 GB it may use/)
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
    const cpu = openStep('mesh', budget)
    const texture = openStep('texture', budgetWithin(cpu.settings), { gpu: true })
    expect([cpu.ramBytes, texture.ramBytes]).toEqual([4 * GiB, 3 * GiB])
    const match = openStep('match', budgetWithin(texture.settings), { gpu: true })
    expect(match.ramBytes).toBe(3 * GiB)
    for (const step of [match, texture, cpu]) step.release()
    setTuningOverride('memory', ['sharedGpuBytes'], undefined)
  })
})
