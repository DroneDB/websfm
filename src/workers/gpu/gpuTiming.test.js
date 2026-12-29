import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.stubGlobal('GPUBufferUsage', { QUERY_RESOLVE: 1, COPY_SRC: 2, MAP_READ: 4, COPY_DST: 8 })
vi.stubGlobal('GPUMapMode', { READ: 1 })

// A device whose timestamp pairs are handed out in order as the buffers are mapped.
function fakeDevice(stamps, features = ['timestamp-query']) {
  return {
    features: new Set(features),
    createQuerySet: vi.fn(() => ({})),
    createBuffer: () => {
      let mapped
      return {
        mapAsync: async () => {
          mapped = BigUint64Array.from(stamps.shift(), BigInt).buffer
        },
        getMappedRange: () => mapped,
        unmap: () => {},
      }
    },
  }
}
const encoder = () => ({ resolveQuerySet: vi.fn(), copyBufferToBuffer: vi.fn() })

let timing
beforeEach(async () => {
  vi.resetModules()
  timing = await import('./gpuTiming.js')
})

function time(timer, type) {
  const t = timer.begin(type)
  t.resolve(encoder())
  return t.read()
}

describe('passTimer', () => {
  it('is off until the worker is told to measure, and needs timestamp-query', () => {
    const device = fakeDevice([])
    expect(timing.passTimer(device)).toBeNull()
    expect(device.createQuerySet).not.toHaveBeenCalled()
    timing.setGpuMeasurement(true)
    expect(timing.passTimer(fakeDevice([], []))).toBeNull()
    expect(timing.passTimer(device)).not.toBeNull()
  })

  it('sums the time of each kind of pass and the time between passes', async () => {
    timing.setGpuMeasurement(true)
    const ns = (ms) => ms * 1e6
    const timer = timing.passTimer(
      fakeDevice([
        [ns(10), ns(12)],
        [ns(15), ns(16)],
        [ns(15.5), ns(19)], // overlaps the pass before it: no idle time between them
      ]),
    )
    await time(timer, 'depth.first.init')
    await time(timer, 'depth.first.sweep')
    await time(timer, 'depth.first.sweep')
    expect(await timing.takeGpuTimes()).toEqual({
      passes: {
        'depth.first.init': { count: 1, ms: 2, longestMs: 2 },
        'depth.first.sweep': { count: 2, ms: 4.5, longestMs: 3.5 },
      },
      idleMs: 3,
      firstMs: 10,
      lastMs: 19,
      dropped: 0,
    })
    expect(await timing.takeGpuTimes()).toBeNull()
  })

  it('leaves a pass untimed, and counts it, when every query is in use', async () => {
    timing.setGpuMeasurement(true)
    const timer = timing.passTimer(fakeDevice([]))
    let started = 0
    while (timer.begin('match.full')) started++
    expect(started).toBe(256)
    expect(timing.takeGpuTimesNow()).toMatchObject({ passes: {}, dropped: 1 })
  })
})
