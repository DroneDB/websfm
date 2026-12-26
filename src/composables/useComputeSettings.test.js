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
    expect(settings.memBudgetGb.value).toBe(5)
    expect(settings.memoryRuntime.value).toEqual({
      memBudgetBytes: 5 * GiB,
      ramBudgetBytes: 5 * GiB,
      memCapacityBytes: 5 * GiB,
      memWorkingBytes: 4 * GiB,
    })
    expect(settings.deviceBudgetInfo.source).toBe('navigator.deviceMemory')
    expect(settings.useGpu.value).toBe(false)

    const recs = settings.recommendForDataset({ nImages: 5, scale: 'small' })
    expect(recs.depthmap.quality.value).toBe('high')
    expect(render(recs.depthmap.quality.reason)).toContain('8 GB')
  })

  it('turns the GPU off by default where WebGPU only renders in software, and stores nothing', async () => {
    const storage = memoryStorage()
    vi.stubGlobal('localStorage', storage)
    const adapter = { info: { architecture: 'swiftshader' } }
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, gpu: { requestAdapter: async () => adapter } })
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()

    await vi.waitFor(() => expect(settings.useGpu.value).toBe(false))
    expect(storage.getItem('websfm.compute.useGpu')).toBeNull()
  })

  it('keeps the GPU on when WebGPU gave no adapter yet, and only shows that none was found', async () => {
    vi.useFakeTimers()
    let adapter = null
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, gpu: { requestAdapter: async () => adapter } })
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(settings.gpuFound.value).toBe(false)
    expect(settings.useGpu.value).toBe(true)

    adapter = { info: { vendor: 'nvidia' } }
    await vi.advanceTimersByTimeAsync(30_000)
    useComputeSettings()
    await vi.waitFor(() => expect(settings.gpuFound.value).toBe(true))
    vi.useRealTimers()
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
    expect(settings.memBudgetGb.value).toBe(5)
    expect(storage.getItem('websfm.dense.memBudgetGb')).toBeNull()
  })

  // Reported GB → the automatic total, what a step works with, what it gets beside a project
  // of 0, 1.4 and 3 GB, the most that can be set. At least 3 GB stay for the browser, the
  // GPU process and the system from 8 GB up. With 4 only 1 does: the tab itself takes 1, and
  // a step with less than its 2 would not run what it always ran.
  it.each([
    [2, 2, 1, [1, 0, 0], 20],
    [4, 3, 2, [2, 0.6, 0], 20],
    [8, 5, 4, [4, 2.6, 1], 20],
    [16, 10, 8, [8, 7.6, 6], 20],
    [32, 24, 16, [16, 16, 16], 32],
    [undefined, 5, 2, [2, 2, 1], 20],
  ])('stays below a reported %s GB: %s GB in all, a step %s', async (deviceMemory, total, working, gets, most) => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory })
    vi.stubGlobal('performance', { now: () => 0 })
    const { useComputeSettings } = await import('./useComputeSettings.js')
    const settings = useComputeSettings()
    const gb = () => [settings.memBudgetGb.value, settings.memoryRuntime.value.memWorkingBytes / GiB]
    expect(gb()).toEqual([total, working])
    if (deviceMemory >= 8) expect(deviceMemory - total).toBeGreaterThanOrEqual(3)
    const { stepAllowance } = await import('../core/memLedger.js')
    gets.forEach((ram, i) => {
      const heldBytes = [0, 1.4, 3][i] * GiB
      const { ramBytes } = stepAllowance({ settings: settings.memoryRuntime.value, heldBytes })
      expect(ramBytes / GiB).toBeCloseTo(ram, 5)
    })
    expect(settings.MAX_BUDGET_GB).toBe(most)
    // Raising the budget by hand never gives a step less; lowering it does.
    settings.setMemBudgetGb(total + 1)
    expect(gb()[1]).toBeGreaterThanOrEqual(working)
    settings.setMemBudgetGb(total / 2)
    expect(gb()[1]).toBeCloseTo(working / 2, 1)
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
