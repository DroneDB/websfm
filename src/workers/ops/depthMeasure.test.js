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

// The photo is 1600×1200, two levels of the pyramid: at one iteration 1.5 sweeps a pixel where a
// crop has 1, so a pixel of a crop counts as 1/1.5 of a pixel of the map.
const speedOf = ({ units, ms }) => (units / ms) * 1.5
const sides = (...list) => list.map((s) => `${s}×${s}`)

describe('measureDepthMaps', () => {
  it.each([
    // [case, the time of a call of that many pixels (the n-th call), the sides of the calls]
    [
      'starts on a small crop where the photo has few points, and grows it',
      (px) => px / 200,
      [32, 32, 64, 128, 256, 512],
    ],
    ['takes no fixed cost of a call for the speed', (px) => 700 + px / 200, [32, 32, 64, 256]],
    [
      'takes no time of the first call, however long',
      (px, n) => (n === 1 ? 30_000 : px / 200),
      [32, 32, 64, 128, 256, 512],
    ],
  ])('%s', async (_, costMs, calls) => {
    const got = await measure(costMs)
    expect(at.calls).toEqual(sides(...calls))
    expect(got).toMatchObject({ done: true, failed: null })
    expect(speedOf(got)).toBeCloseTo(200)
    expect(got.samples.map((s) => `${s.width}×${s.height}`)).toEqual(sides(...calls.slice(1)))
  })

  it('tells no speed where a call does not end inside a map, before its next level', async () => {
    // The whole photo has two levels: the first one passes the limit, the other never starts.
    const got = await measure((px) => (px === 800 * 600 ? 20_000 : 10))
    expect(at.calls).toEqual([...sides(32, 32, 64, 256, 1024), '800×600'])
    // The pairs before it differ by nothing: the fixed cost hides the growth.
    expect(got).toMatchObject({ done: false, failed: null })
    expect(got.units).toBeCloseTo(W * H)
  })

  it('tells the error of a call that fails', async () => {
    const got = await measure(() => {
      throw new Error('out of memory')
    })
    expect(got).toMatchObject({ done: false, failed: 'out of memory' })
  })
})
