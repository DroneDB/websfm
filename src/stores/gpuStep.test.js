import { describe, it, expect, vi, beforeEach } from 'vitest'
import { gpuStepLimits } from './gpuStep.js'
import { _resetFlagsForTests, setTuningOverride } from './tuningOverrides.js'

const at = vi.hoisted(() => ({ kept: new Map(), probes: [], caps: [] }))
vi.mock('../workers/computeClient.js', () => ({
  isAbort: () => false,
  setGpuCaps: (caps) => at.caps.push(caps),
  gpuDescribe: async () => ({ vendor: 'v', architecture: 'a', engine: 'e', bufferBytes: 2, bindingBytes: 1 }),
  gpuProbeVram: async (limits) => (at.probes.push(limits), { usableVramBytes: 5000, uploadBps: 1, readbackBps: 1 }),
}))
vi.mock('../utils/localPrefs.js', async (original) => ({
  ...(await original()),
  prefGet: (key) => at.kept.get(key) ?? null,
  prefSet: (key, text) => void at.kept.set(key, text),
}))
vi.mock('../workers/gpu/deviceAdapter.js', async (original) => ({
  ...(await original()),
  requestGpuAdapter: async () => null,
}))

const limits = () => gpuStepLimits({ useGpu: true, log: () => {}, source: 'Dense' })

describe('gpuStepLimits', () => {
  beforeEach(() => {
    at.kept.clear()
    at.probes.length = at.caps.length = 0
    _resetFlagsForTests()
  })

  it('measures the GPU memory once for a computer', async () => {
    expect([(await limits()).vramBytes, (await limits()).vramBytes, at.probes.length]).toEqual([5000, 5000, 1])
  })

  it('takes the debug flags’ limits, and measures nothing beside a set size', async () => {
    setTuningOverride('compute', ['gpuVramMiB'], 1)
    setTuningOverride('compute', ['gpuBufferMiB'], 256)
    expect([(await limits()).vramBytes, at.probes.length]).toEqual([2 ** 20, 0])
    expect(at.caps).toEqual([{ maxBufferSize: 256 * 2 ** 20 }])
    expect(at.kept.size).toBe(0)
  })
})
