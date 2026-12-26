import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '../core/i18n/index.js'

const GiB = 1024 ** 3

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  }
}

describe('useComputeSettings hardware budget wiring', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory: 8 })
    vi.stubGlobal('localStorage', memoryStorage())
  })

  it('uses the detected budget and supplies device memory to recommendations', async () => {
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()

    expect(settings.memBudgetAuto.value).toBe(true)
    // Half of the reported memory is the working memory; the budget is the tab's total.
    expect(settings.memBudgetGb.value).toBe(10)
    expect(settings.memoryRuntime.value).toEqual({
      memBudgetBytes: 10 * GiB,
      ramBudgetBytes: 10 * GiB,
      memCapacityBytes: 10 * GiB,
    })
    expect(settings.deviceBudgetInfo.source).toBe('navigator.deviceMemory')
    expect(settings.useGpu.value).toBe(false)

    const recs = settings.recommendForDataset({ nImages: 5, scale: 'small' })
    expect(recs.depthmap.quality.value).toBe('high')
    expect(render(recs.depthmap.quality.reason)).toContain('8 GB')
  })

  it('preserves a manual safety limit and can reset it to automatic', async () => {
    const storage = memoryStorage({ 'websfm.dense.memBudgetGb': '3' })
    vi.stubGlobal('localStorage', storage)
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()

    expect(settings.memBudgetAuto.value).toBe(false)
    expect(settings.memBudgetBytes.value).toBe(3 * GiB)

    settings.setMemBudgetGb(1.5)
    expect(storage.getItem('websfm.dense.memBudgetGb')).toBe('1.5')
    expect(settings.memBudgetBytes.value).toBe(1.5 * GiB)

    settings.resetMemBudgetAuto()
    expect(settings.memBudgetAuto.value).toBe(true)
    expect(settings.memBudgetGb.value).toBe(10)
    expect(storage.getItem('websfm.dense.memBudgetGb')).toBeNull()
  })

  // A value stored before the budget was the tab's total is the working memory of a step,
  // until it is set again.
  it.each(['2', '4'])('keeps the meaning of an unmarked stored %s GB', async (gb) => {
    const storage = memoryStorage({ 'websfm.dense.memBudgetGb': gb })
    vi.stubGlobal('localStorage', storage)
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()
    const bytes = Number(gb) * GiB

    expect(settings.memBudgetPerStep.value).toBe(true)
    expect(settings.memoryRuntime.value).toEqual({ memBudgetBytes: bytes, ramBudgetBytes: bytes })
    settings.setMemBudgetGb(Number(gb))
    expect(settings.memBudgetPerStep.value).toBe(false)
    expect(settings.memoryRuntime.value.memCapacityBytes).toBe(bytes)
    expect(storage.getItem('websfm.dense.memBudgetScope')).toBe('tab')
  })

  it('enables GPU by default when WebGPU is exposed', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory: 8, gpu: {} })
    const { useComputeSettings } = await import('./useComputeSettings.js')

    expect(useComputeSettings().useGpu.value).toBe(true)
  })

  it('preserves an explicit GPU opt-out', async () => {
    const storage = memoryStorage({ 'websfm.compute.useGpu': 'false' })
    vi.stubGlobal('localStorage', storage)
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory: 8, gpu: {} })
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()

    expect(settings.useGpu.value).toBe(false)
    settings.setUseGpu(true)
    await nextTick()
    expect(storage.getItem('websfm.compute.useGpu')).toBe('true')
  })
})
