import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A device lost mid-run: ensureDevice finds none when the next map asks.
const { ensureDevice, lossDetailSoon } = vi.hoisted(() => ({
  ensureDevice: vi.fn(async () => null),
  lossDetailSoon: vi.fn(async () => ''),
}))
vi.mock('./device.js', () => ({ ensureDevice, isGpuAvailable: () => true, lossDetail: () => '', lossDetailSoon }))

const { computeDepthMapGPU, keepSourcePlanes, watchRetries } = await import('./depthMapGpu.js')
const { depthMapOnBackend } = await import('../ops/depthBackend.js')
const { createDepthVram } = await import('../ops/depthVram.js')
const { DENSE_TUNING } = await import('../../core/tuning.js')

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
    let lose,
      lost = false
    const asked = new Promise((told) => {
      ensureDevice.mockImplementationOnce(() => {
        told()
        return new Promise((resolve) => (lose = () => resolve(null)))
      })
    })
    ensureDevice.mockImplementationOnce(async () => {
      expect(lost, 'the second call asks after the first has failed').toBe(true)
      return null
    })
    const first = call()
    const second = call()
    await asked
    lost = true
    lose()
    await expect(first).rejects.toThrow(/lost/)
    await expect(second).rejects.toThrow(/lost/)
  })
})

// A device that runs a whole call. Passes are under way until something waits for the
// queue; `staged` counts the bytes uploaded meanwhile (upload.js). Readbacks answer at
// once, or with `hold` when `answer()` says so. `slow` is the ms the clock moves in a wait for finished work, the browser's
// fixed wait: Firefox answers late.
function fakeState({ slow = 0 } = {}) {
  const fake = { hold: false, busy: false, staged: 0, failing: null, calls: 0, widest: 0 }
  const pending = [] // the readbacks not answered
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  const upload = (bytes) => {
    if (fake.busy && bytes > 1000) fake.staged += bytes
  }
  // As a browser rejects a readback: an error whose message cannot be changed.
  const answerMap = ({ resolve, reject }) => {
    fake.busy = false
    if (fake.failing) reject(new DOMException(fake.failing, 'OperationError'))
    else resolve()
  }
  const device = {
    limits: {},
    createShaderModule: () => ({}),
    createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createSampler: () => ({}),
    createBindGroup: () => (fake.calls++, {}),
    pushErrorScope() {},
    popErrorScope: async () => null,
    createTexture: ({ size: [w, h] }) => {
      fake.widest = Math.max(fake.widest, w, h)
      return { createView: () => ({}), destroy() {} }
    },
    createBuffer: ({ size }) => ({
      destroy() {},
      unmap() {},
      getMappedRange: () => new ArrayBuffer(size),
      mapAsync: () =>
        new Promise((resolve, reject) => {
          if (!fake.hold) return queueMicrotask(() => answerMap({ resolve, reject }))
          pending.push({ resolve, reject })
        }),
    }),
    createCommandEncoder: () => {
      let compute = false
      return {
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups: () => (compute = true),
          end() {},
        }),
        copyBufferToBuffer() {},
        copyTextureToTexture() {},
        finish: () => ({ compute }),
      }
    },
    queue: {
      writeBuffer: (_b, _o, data, _from, size) => upload(size ?? data.byteLength),
      writeTexture: (_to, _data, layout, size) => upload(layout.bytesPerRow * size.height),
      submit: (buffers) => {
        if (buffers.some((b) => b.compute)) fake.busy = true
      },
      onSubmittedWorkDone: async () => {
        clock += slow
        fake.busy = false
      },
    },
  }
  fake.state = { device, lossInfo: null }
  fake.pending = () => pending.length
  fake.answer = () => pending.splice(0).forEach(answerMap)
  return fake
}

const gray = new Uint8Array(64 * 64)
const K = { fx: 60, fy: 60, cx: 32, cy: 32 }
const source = {
  gray,
  w: 64,
  h: 64,
  K,
  R: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t: [0.1, 0, 0],
}
// The fake's promises are all settled from the microtask queue, so once that is drained,
// which is when this runs, every call stands where it waits for the test.
const drained = () => new Promise((resolve) => setImmediate(resolve))

const call = (plan) =>
  computeDepthMapGPU(gray, 64, 64, K, [source], { depthMin: 1, depthMax: 2, iterations: 1, ...(plan && { plan }) })

describe('computeDepthMapGPU with a device that answers', () => {
  beforeEach(() => {
    vi.stubGlobal('GPUTextureUsage', {})
    vi.stubGlobal('GPUBufferUsage', {})
    vi.stubGlobal('GPUMapMode', {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    ensureDevice.mockReset()
    keepSourcePlanes(0)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  // Two calls on a device that is lost under them; `after` is what the run then gets.
  const loseTwo = async (after, plan) => {
    const old = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? after() : old.state))
    old.hold = true
    const both = Promise.allSettled([call(plan), call(plan)])
    await drained()
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    return { old, both: await both }
  }

  it('makes no call again after a lost device, and says so of both', async () => {
    const told = vi.fn()
    watchRetries(told)
    const next = fakeState()
    const { both } = await loseTwo(() => next.state)
    expect(both.map((r) => [r.reason.message, r.reason.deviceLost])).toEqual([
      ['gone', true],
      ['gone', true],
    ])
    expect(told).not.toHaveBeenCalled()
    watchRetries(null)
    expect(next.calls).toBe(0)
    // The device is not given up: the next map's call runs.
    expect((await call()).depth).toHaveLength(64 * 64)
  })

  it('takes a plan’s calls only on the device that took its first', async () => {
    const plan = { state: null, alone: false }
    const next = fakeState()
    const { old } = await loseTwo(() => next.state, plan)
    // A later call of a map under way at the loss: that loss, whichever device is there now.
    for (const there of [next.state, null]) {
      ensureDevice.mockResolvedValue(there)
      await expect(call(plan)).rejects.toMatchObject({ deviceLost: true, loss: old.state.lossInfo })
    }
    ensureDevice.mockResolvedValue(next.state)
    expect((await call({ state: null, alone: true })).depth).toHaveLength(64 * 64)
    expect(next.calls).toBe(1)
  })

  it('computes both maps under way at a loss again in the smaller tiles of the new plan', async () => {
    const width = 1500,
      height = 1000
    const photo = { gray: new Uint8Array(width * height), K: { fx: 1500, fy: 1500, cx: 750, cy: 500 } }
    const cam = (x) => ({ R: source.R, t: [x, 0, 0] })
    const old = fakeState(),
      next = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? next.state : old.state))
    old.hold = true
    const bk = { backend: computeDepthMapGPU, limits: {}, gpuFallbacks: 0, probe: null, gpuMaps: 1 }
    const events = []
    const map = { sizes: [{ width, height }], tileOverlap: DENSE_TUNING.depthTileOverlap, sources: 1 }
    const vram = createDepthVram({
      bk,
      gpu: { vramBytes: 100 * 2 ** 20 },
      map,
      tilePx: 0,
      emit: (ev, [a]) => events.push([ev, a]),
    })
    vram.fit()
    const mapOf = (k) =>
      depthMapOnBackend(bk, {
        k,
        total: 3,
        img: { name: `${k}` },
        ref: { ...photo, width, height, cam: cam(0) },
        sources: [{ gray: photo.gray, w: width, h: height, K: photo.K, cam: cam(0.1), mask: null }],
        sparsePos: Float64Array.from({ length: 90 }, (_, i) => (i % 3 === 2 ? 4 + (i % 5) / 4 : ((i * 7) % 11) / 11)),
        srcUuids: ['x'],
        settingsFor: () => ({ iterations: 1, coarseLong: 1500, tilePx: vram.tilePx, gpuPlan: vram.plan }),
        logHooks: {},
        geomInputs: null,
        lost: vram.lost,
        canProbe: false,
        settings: {},
        emit: () => {},
      })
    const both = Promise.all([mapOf(1), mapOf(2)])
    await drained()
    expect([old.pending(), old.widest]).toEqual([4, width])
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    for (const { dm } of await both) expect(dm.depth).toHaveLength(width * height)
    expect(events.filter(([ev]) => ev === 'depthTiles').map(([, e]) => e.tilePx)).toEqual([768])
    expect(next.widest).toBeGreaterThan(0)
    expect(next.widest).toBeLessThanOrEqual(768 + 2 * map.tileOverlap)
    expect(events.filter(([ev]) => ev === 'gpuLoss')).toHaveLength(1)
    expect([bk.backend, bk.gpuFallbacks]).toEqual([computeDepthMapGPU, 0])
  })

  it('gives the kept planes up and makes a call again whose readback fails', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    keepSourcePlanes(1e6)
    fake.hold = true
    const one = call()
    await drained()
    fake.failing = 'out of memory'
    fake.answer()
    fake.failing = null
    fake.hold = false
    expect((await one).depth).toHaveLength(64 * 64)
    expect(fake.calls).toBe(2)
  })

  it('says that the device was lost in the error of a failed readback', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    lossDetailSoon.mockResolvedValueOnce('; device lost (unknown)')
    fake.state.lossInfo = { reason: 'unknown' }
    fake.failing = 'unmapped'
    const error = await call().catch((e) => e)
    expect(error.message).toBe('unmapped; device lost (unknown)')
    expect(error.deviceLost).toBe(true)
  })

  it('fails a call that was alone and had no planes kept', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    fake.failing = 'bad'
    await expect(call()).rejects.toThrow('bad')
    expect(fake.calls).toBe(1)
  })

  // The next call's uploads may queue behind the passes of the one before only where the
  // browser reports finished work at once.
  it('runs the next call up to its readback behind the one before, finished work told at once', async () => {
    const fake = fakeState()
    ensureDevice.mockResolvedValue(fake.state)
    fake.hold = true
    const all = Promise.all([call(), call(), call()])
    await drained()
    expect(fake.pending()).toBe(6) // all three read back at once: two buffers each
    expect(fake.staged).toBeGreaterThan(0)
    fake.answer()
    await all
  })

  it('keeps the device to the end of a call, finished work told late', async () => {
    const fake = fakeState({ slow: 100 })
    ensureDevice.mockResolvedValue(fake.state)
    fake.hold = true
    const all = Promise.all([call(), call(), call()])
    for (let done = 0; done < 3; done++) {
      await drained()
      expect(fake.pending()).toBe(2) // one call at a time
      fake.answer()
    }
    await all
    expect(fake.staged).toBe(0)
  })
})
