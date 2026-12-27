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

// A device that answers as far as the first texture, where it fails saying `failure`.
const deviceFailing = (failure) => ({
  limits: {},
  queue: { onSubmittedWorkDone: async () => {} },
  createShaderModule: () => ({}),
  createComputePipeline: () => ({}),
  createSampler: () => ({}),
  pushErrorScope() {},
  popErrorScope: async () => null,
  createTexture() {
    throw new Error(failure)
  },
})

describe('computeDepthMapGPU on a device that is lost with two calls on it', () => {
  it('fails the first and makes the second again on a new device', async () => {
    vi.stubGlobal('GPUTextureUsage', {})
    const gray = new Uint8Array(16)
    const K = { fx: 4, fy: 4, cx: 2, cy: 2 }
    const call = () => computeDepthMapGPU(gray, 4, 4, K, [{ gray, w: 4, h: 4, K }], { depthMin: 1, depthMax: 2 })
    const lost = { device: deviceFailing('on the lost one'), lossInfo: { reason: 'unknown' } }
    ensureDevice.mockReset()
    ensureDevice.mockResolvedValueOnce(lost).mockResolvedValueOnce(lost)
    ensureDevice.mockResolvedValue({ device: deviceFailing('on the new one'), lossInfo: null })
    const [first, second] = await Promise.allSettled([call(), call()])
    expect(first.reason.message).toBe('on the lost one')
    expect(second.reason.message).toBe('on the new one')
    expect(ensureDevice).toHaveBeenCalledTimes(3)
    vi.unstubAllGlobals()
  })
})
