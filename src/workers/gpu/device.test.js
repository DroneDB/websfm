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

describe('a request that the browser does not answer', () => {
  afterEach(() => vi.useRealTimers())

  it.each(['requestAdapter', 'requestDevice'])(
    'is not the next caller’s after its limit, and gives the device if it answers: %s',
    async (hangs) => {
      vi.resetModules()
      vi.useFakeTimers()
      const fake = fakeGpu()
      let answer,
        requests = 0
      const held = new Promise((resolve) => (answer = resolve))
      const request = fake.gpu.requestAdapter
      const open = async () => {
        const adapter = await request()
        const give = adapter.requestDevice
        adapter.requestDevice = () => (hangs === 'requestDevice' && requests === 1 ? held.then(give) : give())
        return adapter
      }
      vi.stubGlobal('navigator', {
        gpu: {
          requestAdapter: () => {
            if (++requests > 1) return Promise.resolve(null)
            return hangs === 'requestAdapter' ? held.then(open) : open()
          },
        },
      })
      const device = await import('./device.js')
      const { ANSWER_LIMIT_MS } = await import('./deviceAdapter.js')
      const first = device.ensureDevice({ again: true })
      expect(device.ensureDevice({ again: true })).toBe(first)
      await vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS)
      expect(await device.ensureDevice({ again: true })).toBeNull()
      expect(requests).toBe(2)
      answer()
      const state = await first
      expect(state.device).toBe(fake.devices[0])
      expect(await device.ensureDevice()).toBe(state)
    },
  )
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
