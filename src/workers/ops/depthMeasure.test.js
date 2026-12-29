import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The kernel is a stand-in that moves the clock by what the test says of its call, so the
// measurement runs in no time: `calls` are the sizes it was asked for.
const at = { now: 0, calls: [], costMs: () => 0 }
vi.mock('../gpu/device.js', () => ({ ensureDevice: async () => ({}), isGpuAvailable: () => true }))
// The same stand-in as the kernel of the processor.
vi.mock('../../core/sfm/reconstruction.js', async (original) => ({
  ...(await original()),
  startThreadPool: async () => 0,
  computeDepthMap: async (...args) => (await import('../gpu/depthMapGpu.js')).computeDepthMapGPU(...args),
}))
vi.mock('../gpu/depthMapGpu.js', () => ({
  prepareDepthMapGPU: async () => ({ waitMs: 0 }),
  computeDepthMapGPU: async (_gray, w, h) => {
    at.calls.push(`${w}×${h}`)
    at.now += at.costMs(w * h, at.calls.length)
    const planes = { depth: new Float32Array(w * h).fill(5), cost: new Float32Array(w * h) }
    return { ...planes, width: w, height: h }
  },
}))

const { makeDepthMeasureOps } = await import('./depthMeasure.js')
const { CPU, GPU } = await import('../../core/computeDecision.js')

const W = 1600,
  H = 1200
const R = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const photo = (uuid, x) => ({
  uuid,
  name: uuid,
  url: uuid,
  mask: null,
  R,
  t: [x, 0, 0],
  K: { fx: W, fy: W, cx: W / 2, cy: H / 2 },
  width: W,
  height: H,
})
const rasterize = async () => ({
  data: new Uint8ClampedArray(4 * W * H),
  width: W,
  height: H,
  scale: 1,
  scaleXY: [1, 1],
})
// Three points far from each other, as on a film scan with few: no crop holds two of them.
const FEW = new Float64Array([-2, -1.5, 5, 0, 0, 6, 2, 1.5, 7])

const measure = async (costMs, { pos = FEW, processor = GPU, firstLimitMs } = {}) => {
  Object.assign(at, { now: 0, calls: [], costMs })
  const { result } = await makeDepthMeasureOps({ rasterize }).measureDepthMaps([
    {
      ref: photo('a', 0),
      sources: [photo('b', -1)],
      pos,
      settings: { maxDim: W, iterations: 1, planarPrior: false, viewSelection: 'bestk' },
      processor,
      limitMs: 10_000,
      firstLimitMs,
    },
  ])
  return result
}

beforeEach(() => vi.spyOn(performance, 'now').mockImplementation(() => at.now))
afterEach(() => vi.restoreAllMocks())

const sides = (...list) => list.map((s) => `${s}×${s}`)

describe('measureDepthMaps', () => {
  it.each([
    // [case, the time of a call of that many pixels (the n-th call), the sides of the calls, the
    // pixels of the speed, whether that is the whole photo's]
    [
      'starts on a small crop where the photo has few points, and grows it to a second',
      (px) => px / 200,
      sides(128, 128, 256, 512),
      512 * 512,
      false,
    ],
    [
      'takes no time of the first call, however long it is within its limit',
      (px, n) => (n === 1 ? 30_000 : px / 200),
      sides(128, 128, 256, 512),
      512 * 512,
      false,
    ],
    [
      'times the whole photo where it is short, after a second call',
      (px) => px / 1000,
      [...sides(128, 128, 256, 512, 1024), '1600×1200'],
      W * H,
      true,
    ],
  ])('%s', async (_, costMs, calls, units, whole) => {
    const got = await measure(costMs)
    // The whole photo runs in two levels, the coarse one first.
    expect(at.calls).toEqual(calls.flatMap((c) => (c === '1600×1200' ? ['800×600', c] : [c])))
    expect(got).toMatchObject({ done: true, failed: null, units, whole })
    expect(got.samples.map((s) => `${s.width}×${s.height}`)).toEqual(calls.slice(1))
  })

  it('gives no speed where a call does not end inside a map, before its next level', async () => {
    const got = await measure((px) => (px === 800 * 600 ? 20_000 : 10))
    expect(at.calls).toEqual([...sides(128, 128, 256, 512, 1024), '800×600'])
    expect(got).toMatchObject({ done: false, failed: null, units: W * H })
  })

  it.each([
    // [case, how it is measured, the calls, the units of the speed, or of the call not ended]
    ['a first call over the limit given to it', { firstLimitMs: 1000 }, sides(128), 128 * 128],
    ['on the processor, a first call over the limit: no second one', { processor: CPU }, sides(128), 128 * 128],
  ])('gives no speed: %s', async (_, how, calls, units) => {
    const got = await measure((px, n) => (n === 1 ? 15_000 : px / 200), how)
    expect(at.calls).toEqual(calls)
    expect(got).toMatchObject({ done: false, failed: null, units })
  })

  it('keeps the speed of the crop where the whole photo fails', async () => {
    const got = await measure((px) => {
      if (px > 1024 * 1024) throw new Error('out of memory')
      return px / 1000
    })
    expect(got).toMatchObject({ done: true, failed: null, whole: false, units: 1024 * 1024, error: 'out of memory' })
  })

  it('tells the error of a call that fails', async () => {
    const got = await measure(() => {
      throw new Error('out of memory')
    })
    expect(got).toMatchObject({ done: false, failed: 'out of memory' })
  })
})
