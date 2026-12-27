import { describe, it, expect, vi } from 'vitest'

// A device lost mid-run: ensureDevice finds none when the next map asks.
const ensureDevice = vi.hoisted(() => vi.fn(async () => null))
vi.mock('./device.js', () => ({ ensureDevice, lossDetail: () => '', lossDetailSoon: async () => '' }))

const { computeDepthMapGPU } = await import('./depthMapGpu.js')

describe('computeDepthMapGPU without a device', () => {
  it('throws, so the map falls back to the CPU instead of being skipped', async () => {
    const gray = new Uint8Array(16)
    const K = { fx: 4, fy: 4, cx: 2, cy: 2 }
    await expect(computeDepthMapGPU(gray, 4, 4, K, [{ gray, w: 4, h: 4, K }], {})).rejects.toThrow(/lost/)
  })
})

describe('computeDepthMapGPU called again before it is done', () => {
  it('takes one call at a time, and a call that failed does not hold the next', async () => {
    const gray = new Uint8Array(16)
    const K = { fx: 4, fy: 4, cx: 2, cy: 2 }
    const call = () => computeDepthMapGPU(gray, 4, 4, K, [{ gray, w: 4, h: 4, K }], {})
    let lose
    ensureDevice.mockClear()
    ensureDevice.mockImplementationOnce(() => new Promise((resolve) => (lose = () => resolve(null))))
    const first = call()
    const second = call()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ensureDevice).toHaveBeenCalledTimes(1)
    lose()
    await expect(first).rejects.toThrow(/lost/)
    await expect(second).rejects.toThrow(/lost/)
    expect(ensureDevice).toHaveBeenCalledTimes(2)
  })
})
