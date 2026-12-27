import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useGpuHint } from './useGpuHint.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { gpuName } from '../utils/systemInfo.js'

vi.mock('../workers/gpu/deviceAdapter.js', () => ({ requestGpuAdapter: vi.fn() }))
vi.mock('../utils/systemInfo.js', () => ({ gpuName: vi.fn() }))

const stored = new Map()
const on = (platform) => vi.stubGlobal('navigator', { userAgent: '', userAgentData: { platform } })
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  stored.clear()
  vi.stubGlobal('localStorage', {
    getItem: (k) => stored.get(k) ?? null,
    setItem: (k, v) => stored.set(k, v),
  })
  requestGpuAdapter.mockResolvedValue({ info: { vendor: 'amd', architecture: 'rdna-2' } })
  gpuName.mockResolvedValue('ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11)')
})
afterEach(() => vi.unstubAllGlobals())

describe('the integrated GPU hint', () => {
  it('shows on Windows until it is hidden, and stays hidden', async () => {
    on('Windows')
    const hint = useGpuHint()
    await settled()
    expect(hint.shown.value).toBe(true)
    hint.hide()
    expect(hint.shown.value).toBe(false)
    const next = useGpuHint()
    await settled()
    expect(next.shown.value).toBe(false)
  })
  it.each([
    ['Linux', 'ANGLE (AMD, AMD Radeon(TM) Graphics, OpenGL)'],
    ['Windows', 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11)'],
  ])('does not show on %s with %s', async (platform, name) => {
    on(platform)
    gpuName.mockResolvedValue(name)
    const hint = useGpuHint()
    await settled()
    expect(hint.shown.value).toBe(false)
  })
})
