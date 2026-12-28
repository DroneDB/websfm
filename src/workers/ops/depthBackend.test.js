import { describe, it, expect, vi, beforeEach } from 'vitest'

// The kernels are stand-ins: a map on the "GPU" fails where the test says so.
const calls = []
const planes = { depth: new Float32Array(100), normals: null }
// false, true (an error of its own) or the error the GPU map fails with.
let gpuFails = () => false
vi.mock('../../core/dense/mvs.js', async (original) => ({
  checkFirstPassSize: (await original()).checkFirstPassSize,
  depthMapForImage: vi.fn(async (ref, _s, _p, _ds, backend) => {
    calls.push({ img: ref.name, gpu: !!backend })
    const failure = backend && gpuFails(ref.name)
    if (failure) throw failure === true ? new Error('device hiccup') : failure
    return { ok: true }
  }),
  geomDepthMapForImage: vi.fn(async () => ({ ok: true })),
}))
// What the browser answers a request for a device with.
let ensureDevice = async () => ({})
vi.mock('../gpu/device.js', () => ({ isGpuAvailable: () => true, ensureDevice: (options) => ensureDevice(options) }))
vi.mock('../gpu/depthMapGpu.js', () => ({ computeDepthMapGPU: vi.fn(), prepareDepthMapGPU: vi.fn() }))
vi.mock('../../core/sfm/reconstruction.js', () => ({ startThreadPool: vi.fn() }))

const { chooseDepthBackend, depthMapOnBackend, gpuIsBack } = await import('./depthBackend.js')
const { ANSWER_LIMIT_MS } = await import('../gpu/deviceAdapter.js')
const { geomDepthMapForImage } = await import('../../core/dense/mvs.js')

async function runMaps(names, bk, emit = () => {}) {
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
      emit: (ev, line) => {
        emit(ev, line)
        lines.push(line[0])
      },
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
    const bk = { backend: 'gpu', gpuFallbacks: 0, gpuMaps: 0 }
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
    const bk = { backend: 'gpu', gpuFallbacks: 0, gpuMaps: 0 }
    await Promise.all([runMaps(['a'], bk), runMaps(['b'], bk)])
    expect([bk.backend, bk.gpuErrorsInRow, bk.losses]).toEqual(['gpu', 1, 1])
    await runMaps(['d'], bk)
    expect(bk.backend).toBeUndefined()
  })

  it('times the first map of a pass that starts on the CPU after the GPU was left, and only that one', async () => {
    const timed = async (leftGpu) => {
      const rates = []
      const bk = await chooseDepthBackend({ useGpu: false }, () => {}, leftGpu)
      await runMaps(['a', 'b'], bk, (ev) => ev === 'cpuRate' && rates.push(ev))
      return rates.length
    }
    expect([await timed('device-lost'), await timed(null)]).toEqual([1, 0])
  })

  it('keeps the rest on the CPU after two maps in a row fail on the GPU', async () => {
    gpuFails = (n) => n !== 'a'
    const bk = { backend: 'gpu', gpuFallbacks: 0, gpuMaps: 0 }
    const lines = await runMaps(['a', 'b', 'c', 'd'], bk)
    expect(calls.map((c) => `${c.img}${c.gpu ? 'G' : 'C'}`)).toEqual(['aG', 'bG', 'bC', 'cG', 'cC', 'dC'])
    expect(bk.backend).toBeUndefined()
    expect(lines.some((l) => /stays on the CPU/.test(l))).toBe(true)
  })
})

describe('depthMapOnBackend in the geometric pass', () => {
  const job = (ph, srcDepth) => ({
    k: 1,
    img: { name: 'a' },
    ref: { name: 'a', width: 10, height: 10 },
    sources: [{ w: 10, h: 10 }],
    sparsePos: new Float64Array(0),
    settingsFor: () => ({}),
    logHooks: {},
    geomInputs: async () => ({ ph, srcDepth }),
    emit: () => {},
  })
  const larger = new Float32Array(121)
  it.each([
    ['its own first-pass planes', { ...planes, depth: larger }, [planes.depth]],
    ["a source's depths", planes, [larger]],
  ])('refuses %s of another size, on either backend, as no error of the GPU', async (_, ph, srcDepth) => {
    for (const backend of ['gpu', undefined]) {
      const bk = { backend, gpuFallbacks: 0, gpuMaps: 0 }
      await expect(depthMapOnBackend(bk, job(ph, srcDepth))).rejects.toThrow(/this run works at 10×10 px/)
      expect(bk.gpuFallbacks).toBe(0)
    }
    expect(geomDepthMapForImage).not.toHaveBeenCalled()
    await depthMapOnBackend({ backend: 'gpu', gpuFallbacks: 0, gpuMaps: 0 }, job(planes, [null]))
    expect(geomDepthMapForImage).toHaveBeenCalledTimes(1)
    geomDepthMapForImage.mockClear()
  })
})

describe('gpuIsBack, between two maps of a run that waits for its GPU', () => {
  const state = { device: {}, limits: {}, info: { vendor: 'v' } }
  let asks, told
  // What it answers, or 'open' while it has not.
  const at = (asked) => {
    let answer = 'open'
    asked.then((a) => (answer = a))
    return async (ms) => (await vi.advanceTimersByTimeAsync(ms), answer)
  }
  const run = () => ({ waits: true })
  const emit = (ev, [a]) => told.push([ev, a])
  beforeEach(() => {
    vi.useFakeTimers()
    asks = []
    told = []
    ensureDevice = () => new Promise((answer) => asks.push(answer))
    return () => {
      vi.useRealTimers()
      ensureDevice = async () => ({})
    }
  })

  it('waits for the answer, so that a GPU that is given costs no map', async () => {
    const after = at(gpuIsBack(run(), emit))
    expect(await after(ANSWER_LIMIT_MS - 1)).toBe('open')
    asks[0](state)
    expect(await after(0)).toBe(true)
    expect(told).toEqual([['gpuBack', { maxTextureDim: null, adapter: { vendor: 'v' } }]])
  })

  it('goes on at once where the browser refuses', async () => {
    const after = at(gpuIsBack(run(), emit))
    asks[0](null)
    expect(await after(0)).toBe(false)
  })

  it('goes on after the limit of a request where none answers, and takes a late answer at the next one', async () => {
    const bk = run()
    const first = at(gpuIsBack(bk, emit))
    expect(await first(ANSWER_LIMIT_MS)).toBe(false)
    // The next boundary makes a request of its own.
    const second = at(gpuIsBack(bk, emit))
    expect([await second(ANSWER_LIMIT_MS), asks.length]).toEqual([false, 2])
    asks[0](state)
    await vi.advanceTimersByTimeAsync(0)
    expect([await at(gpuIsBack(bk, emit))(0), asks.length]).toEqual([true, 2])
  })
})
