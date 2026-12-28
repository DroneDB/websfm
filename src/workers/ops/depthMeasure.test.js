import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The kernel is a stand-in that moves the clock by what the test says of its call, so the
// measurement runs in no time: `calls` are the sizes it was asked for.
const at = { now: 0, calls: [], costMs: () => 0 }
vi.mock('../gpu/device.js', () => ({ ensureDevice: async () => ({}), isGpuAvailable: () => true }))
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
const { GPU } = await import('../../core/computeDecision.js')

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

const measure = async (costMs, pos = FEW) => {
  Object.assign(at, { now: 0, calls: [], costMs })
  const { result } = await makeDepthMeasureOps({ rasterize }).measureDepthMaps([
    {
      ref: photo('a', 0),
      sources: [photo('b', -1)],
      pos,
      settings: { maxDim: W, iterations: 1, planarPrior: false, viewSelection: 'bestk' },
      processor: GPU,
      limitMs: 10_000,
    },
  ])
  return result
}

beforeEach(() => vi.spyOn(performance, 'now').mockImplementation(() => at.now))
afterEach(() => vi.restoreAllMocks())

describe('measureDepthMaps', () => {
  it('starts on a small crop where the photo has few points, and grows it', async () => {
    const got = await measure((px) => px / 200)
    // The first size twice: once to warm up.
    expect(at.calls).toEqual(['128×128', '128×128', '256×256', '512×512'])
    expect(got).toMatchObject({ done: true, failed: null, units: 512 * 512 })
  })

  it.each([
    // [case, the time of a call of that many pixels, the calls, the pixels and the time they are a bound for]
    ['in its warm-up, with no other call', () => 11_000, ['128×128'], [128 * 128, 10_000]],
    [
      // The whole photo has two levels: the first one passes the limit, the other never starts.
      'inside a map, before its next level',
      (px) => (px === 800 * 600 ? 20_000 : 10),
      ['128×128', '128×128', '256×256', '512×512', '1024×1024', '800×600'],
      [W * H, 9950],
    ],
  ])('ends a measurement over its limit %s', async (_, costMs, calls, [units, limitMs]) => {
    const got = await measure(costMs)
    expect(at.calls).toEqual(calls)
    expect(got).toMatchObject({ done: false, failed: null, units, limitMs })
  })

  it('takes a warm-up of more than half the limit as the measurement', async () => {
    const got = await measure(() => 6000)
    expect(at.calls).toEqual(['128×128'])
    expect(got).toMatchObject({ ms: 6000, done: true, units: 128 * 128 })
  })

  it('tells the error of a call that fails after its warm-up too', async () => {
    const got = await measure(() => {
      throw new Error('out of memory')
    })
    expect(got).toMatchObject({ done: false, failed: 'out of memory' })
  })
})
