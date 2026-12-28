import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// A fake WebGPU: each device can be lost by hand, with the reason the browser gives.
function fakeGpu() {
  const devices = []
  const gpu = {
    requestAdapter: async () => ({
      limits: {},
      info: {},
      requestDevice: async () => {
        let lose
        const device = { limits: {}, lost: new Promise((r) => (lose = r)) }
        device.lose = (reason, message) => lose({ reason, message })
        devices.push(device)
        return device
      },
    }),
  }
  return { gpu, devices }
}

describe('lossDetail', () => {
  let device, fake
  beforeEach(async () => {
    vi.resetModules()
    fake = fakeGpu()
    vi.stubGlobal('navigator', { gpu: fake.gpu })
    device = await import('./device.js')
  })

  it('is empty while no device was lost', async () => {
    await device.ensureDevice()
    expect(device.lossDetail()).toBe('')
  })

  it("names the browser's reason once the device is lost", async () => {
    await device.ensureDevice()
    const soon = device.lossDetailSoon(1000)
    fake.devices[0].lose('unknown', 'GPU process crashed')
    expect(await soon).toBe('; device lost (unknown: GPU process crashed)')
  })

  it('keeps no reason for a device the app destroyed itself', async () => {
    await device.ensureDevice()
    fake.devices[0].lose('destroyed', '')
    await Promise.resolve()
    expect(await device.lossDetailSoon(10)).toBe('')
  })

  it('forgets the reason when a new device is acquired', async () => {
    await device.ensureDevice()
    fake.devices[0].lose('unknown', 'GPU process crashed')
    await device.lossDetailSoon(1000)
    await device.ensureDevice()
    expect(device.lossDetail()).toBe('')
  })
})

describe('a failed acquisition', () => {
  afterEach(() => vi.useRealTimers())

  it('is tried again after a while, not on every call', async () => {
    vi.resetModules()
    vi.useFakeTimers()
    const fake = fakeGpu()
    let adapters = 0
    const working = fake.gpu.requestAdapter
    let gone = true // the GPU process restarting: no adapter for now
    vi.stubGlobal('navigator', {
      gpu: { requestAdapter: async () => (adapters++, gone ? null : working()) },
    })
    const device = await import('./device.js')
    const first = device.ensureDevice()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await first).toBeNull()
    expect(adapters).toBe(3)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await device.ensureDevice()).toBeNull()
    expect(adapters).toBe(3) // within the pause: the failure stands
    // A run that waits for the GPU asks now, once.
    expect(await device.ensureDevice({ again: true })).toBeNull()
    expect(adapters).toBe(4)
    gone = false
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await device.ensureDevice()).toMatchObject({ device: fake.devices[0] })
    expect(adapters).toBe(5)
    await device.ensureDevice({ again: true })
    expect(adapters).toBe(5) // a device in hand is kept
  })
})

describe('a request after a lost device that the browser does not answer', () => {
  afterEach(() => vi.useRealTimers())

  // The `held`-th request for an adapter or a device is answered by the test; → the realm.
  async function realm({ hangs = 'requestAdapter', held = 1 } = {}) {
    vi.resetModules()
    vi.useFakeTimers()
    const fake = fakeGpu()
    let answer
    const open = new Promise((resolve) => (answer = resolve))
    const asked = { requestAdapter: 0, requestDevice: 0 }
    const hold = (kind, give) => (++asked[kind] === held && hangs === kind ? open.then(give) : give())
    const request = fake.gpu.requestAdapter
    const adapter = async () => {
      const found = await request()
      const give = found.requestDevice
      found.requestDevice = () => hold('requestDevice', give)
      return found
    }
    vi.stubGlobal('navigator', { userAgent: '', gpu: { requestAdapter: () => hold('requestAdapter', adapter) } })
    const device = await import('./device.js')
    const { ANSWER_LIMIT_MS } = await import('./deviceAdapter.js')
    // What `asking` has answered after `ms`: 'open' where it has not.
    const after = async (asking, ms = ANSWER_LIMIT_MS) => {
      let given = 'open'
      asking.then((state) => (given = state))
      await vi.advanceTimersByTimeAsync(ms)
      return given
    }
    return { device, fake, answer, asked, after }
  }

  it.each(['requestAdapter', 'requestDevice'])(
    'answers none after the limit, and the next call asks anew; a later device is the realm’s: %s',
    async (hangs) => {
      const { device, fake, answer, asked, after } = await realm({ hangs })
      expect(await after(device.ensureDevice({ again: true }))).toBeNull()
      device.ensureDevice({ again: true })
      expect(asked.requestAdapter).toBe(2)
      answer()
      await vi.advanceTimersByTimeAsync(0)
      expect((await device.ensureDevice()).device).toBeDefined()
      expect(fake.devices.length).toBeGreaterThan(0)
    },
  )

  it('is what every acquisition of a realm that lost a device is, also one that does not say so', async () => {
    const { device, fake, after } = await realm({ held: 2 })
    const first = await device.ensureDevice()
    fake.devices[0].lose('unknown', 'GPU process crashed')
    await vi.advanceTimersByTimeAsync(0)
    expect(first.lossInfo).not.toBeNull()
    expect(await after(device.ensureDevice())).toBeNull()
  })

  it('waits for the first device of a run that lost none', async () => {
    const { device, after } = await realm()
    expect(await after(device.ensureDevice(), 10 * 60_000)).toBe('open')
  })

  it.each([
    [
      'depth maps',
      () => import('../ops/dense.js'),
      (ops) => ops.makeDenseOps({}).depthBackend([{ gpu: true, again: true }]),
      { gpu: false },
    ],
    [
      'matching',
      () => import('../ops/match.js'),
      (ops) => ops.makeMatchOps().matchGpuBegin([{ runId: 'r', cacheBudgetBytes: 1, again: true }]),
      { ok: false, cause: 'no-adapter' },
    ],
  ])('lets the job of %s that asks for it end, so that none stays on its worker', async (_, load, job, answer) => {
    const { after } = await realm()
    const ops = await load()
    expect(await after(job(ops))).toMatchObject({ result: answer })
  })

  it('destroys a device that comes once the realm holds another', async () => {
    const { device, fake, answer, after } = await realm()
    const destroyed = []
    expect(await after(device.ensureDevice({ again: true }))).toBeNull()
    const second = await device.ensureDevice({ again: true })
    const push = fake.devices.push.bind(fake.devices)
    fake.devices.push = (made) => push(Object.assign(made, { destroy: () => destroyed.push(made) }))
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]).not.toBe(second.device)
    expect(await device.ensureDevice()).toBe(second)
  })
})

describe('timestamp-query', () => {
  // The features each requestDevice asked for, on an adapter that has `features`.
  async function acquire({ measure, features = ['timestamp-query'], refuse = false }) {
    vi.resetModules()
    const asked = []
    vi.stubGlobal('navigator', {
      gpu: {
        requestAdapter: async () => ({
          limits: {},
          info: {},
          features: new Set(features),
          requestDevice: async ({ requiredFeatures = [] }) => {
            asked.push(requiredFeatures)
            if (refuse && requiredFeatures.length) throw new Error('no such feature')
            return { limits: {}, lost: new Promise(() => {}) }
          },
        }),
      },
    })
    const timing = await import('./gpuTiming.js')
    const device = await import('./device.js')
    timing.setGpuMeasurement(measure)
    expect(await device.ensureDevice()).not.toBeNull()
    return asked
  }

  it('is asked for only while measuring, and only of an adapter that has it', async () => {
    expect(await acquire({ measure: false })).toEqual([[]])
    expect(await acquire({ measure: true, features: [] })).toEqual([[]])
    expect(await acquire({ measure: true })).toEqual([['timestamp-query']])
  })

  it('is left out when the device is refused with it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await acquire({ measure: true, refuse: true })).toEqual([['timestamp-query'], []])
    vi.restoreAllMocks()
  })
})
