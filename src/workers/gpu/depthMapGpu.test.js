import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A device lost mid-run: ensureDevice finds none when the next map asks.
const { ensureDevice, lossDetailSoon } = vi.hoisted(() => ({
  ensureDevice: vi.fn(async () => null),
  lossDetailSoon: vi.fn(async () => ''),
}))
vi.mock('./device.js', () => ({ ensureDevice, lossDetail: () => '', lossDetailSoon }))

const { computeDepthMapGPU, keepSourcePlanes, watchRetries } = await import('./depthMapGpu.js')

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
  const fake = { hold: false, busy: false, staged: 0, failing: null, calls: 0 }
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
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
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

const call = () => computeDepthMapGPU(gray, 64, 64, K, [source], { depthMin: 1, depthMax: 2, iterations: 1 })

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

  it('makes both calls again on a new device when one is lost under them, and stays on it', async () => {
    const old = fakeState(),
      next = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? next.state : old.state))
    old.hold = true
    const both = Promise.all([call(), call()])
    await drained()
    expect(old.pending()).toBe(4) // both read back: two buffers each
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    for (const dm of await both) expect(dm.depth).toHaveLength(64 * 64)
    expect((await call()).depth).toHaveLength(64 * 64)
    expect(next.calls).toBe(3)
  })

  // Two calls on a device that is lost under them; `after` is what the run then gets.
  const loseTwo = async (after) => {
    const old = fakeState()
    ensureDevice.mockImplementation(async () => (old.failing ? after() : old.state))
    old.hold = true
    const both = Promise.allSettled([call(), call()])
    await drained()
    old.failing = 'gone'
    old.state.lossInfo = { reason: 'unknown' }
    old.answer()
    return both
  }

  it('says of both calls that the device was lost when no new one comes', async () => {
    const told = []
    watchRetries((err) => told.push(err.message))
    const both = await loseTwo(() => null)
    expect(both.map((r) => [r.status, r.reason.deviceLost])).toEqual([
      ['rejected', true],
      ['rejected', true],
    ])
    expect(told).toEqual(['gone', 'gone'])
    watchRetries(null)
  })

  it('does not make a call a third time whose second device is lost too', async () => {
    const next = fakeState()
    next.failing = 'gone again'
    next.state.lossInfo = { reason: 'unknown' }
    const both = await loseTwo(() => next.state)
    expect(both.map((r) => r.reason.message)).toEqual(['gone again', 'gone again'])
    expect(both.every((r) => r.reason.deviceLost)).toBe(true)
    expect(next.calls).toBe(2)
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
