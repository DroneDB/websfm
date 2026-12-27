import { describe, it, expect, vi, beforeEach } from 'vitest'

// The kernels are stand-ins: a map on the "GPU" fails where the test says so.
const calls = []
// false, true (an error of its own) or the error the GPU map fails with.
let gpuFails = () => false
vi.mock('../../core/dense/mvs.js', () => ({
  depthMapForImage: vi.fn(async (ref, _s, _p, _ds, backend) => {
    calls.push({ img: ref.name, gpu: !!backend })
    const failure = backend && gpuFails(ref.name)
    if (failure) throw failure === true ? new Error('device hiccup') : failure
    return { ok: true }
  }),
  geomDepthMapForImage: vi.fn(),
}))
vi.mock('../gpu/device.js', () => ({ isGpuAvailable: () => true, ensureDevice: async () => ({}) }))
vi.mock('../gpu/depthMapGpu.js', () => ({ computeDepthMapGPU: vi.fn(), prepareDepthMapGPU: vi.fn() }))
vi.mock('../../core/sfm/reconstruction.js', () => ({ startThreadPool: vi.fn() }))

const { depthMapOnBackend } = await import('./depthBackend.js')

async function runMaps(names, bk) {
  const lines = []
  for (const [k, name] of names.entries()) {
    await depthMapOnBackend(bk, {
      k: k + 1,
      total: names.length,
      img: { name },
      ref: { name, width: 10, height: 10 },
      sources: [],
      sparsePos: new Float64Array(0),
      srcUuids: ['x'],
      settingsFor: () => ({}),
      logHooks: {},
      geomInputs: null,
      canProbe: false,
      settings: {},
      emit: (_, line) => lines.push(line[0]),
    })
  }
  return lines
}

describe('depthMapOnBackend after a GPU error', () => {
  beforeEach(() => {
    calls.length = 0
  })

  it('computes the failed map on the CPU and tries the GPU again on the next', async () => {
    gpuFails = (n) => n === 'b'
    const bk = { backend: 'gpu', gpuFallbacks: 0, probe: null, gpuMaps: 0 }
    const lines = await runMaps(['a', 'b', 'c', 'd'], bk)
    expect(calls.map((c) => `${c.img}${c.gpu ? 'G' : 'C'}`)).toEqual(['aG', 'bG', 'bC', 'cG', 'dG'])
    expect(bk.backend).toBe('gpu')
    expect(lines.some((l) => /the next tries the GPU again/.test(l))).toBe(true)
  })

  // Two maps under way when the device is lost: the second may fail with anything, the
  // loss itself, a readback or no new device. A map started after that counts again.
  it.each([
    ['the loss', Object.assign(new Error('device lost'), { deviceLost: true })],
    ['an error of its own', new Error('unmapped')],
  ])('counts a lost device once for the maps under way, the second failing with %s', async (_, second) => {
    const lost = Object.assign(new Error('device lost'), { deviceLost: true })
    gpuFails = (n) => (n === 'a' ? lost : n === 'b' ? second : n === 'd')
    const bk = { backend: 'gpu', gpuFallbacks: 0, probe: null, gpuMaps: 0 }
    await Promise.all([runMaps(['a'], bk), runMaps(['b'], bk)])
    expect([bk.backend, bk.gpuErrorsInRow, bk.losses]).toEqual(['gpu', 1, 1])
    await runMaps(['d'], bk)
    expect(bk.backend).toBeUndefined()
  })

  it('keeps the rest on the CPU after two maps in a row fail on the GPU', async () => {
    gpuFails = (n) => n !== 'a'
    const bk = { backend: 'gpu', gpuFallbacks: 0, probe: null, gpuMaps: 0 }
    const lines = await runMaps(['a', 'b', 'c', 'd'], bk)
    expect(calls.map((c) => `${c.img}${c.gpu ? 'G' : 'C'}`)).toEqual(['aG', 'bG', 'bC', 'cG', 'cC', 'dC'])
    expect(bk.backend).toBeUndefined()
    expect(lines.some((l) => /stays on the CPU/.test(l))).toBe(true)
  })
})
