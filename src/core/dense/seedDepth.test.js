import { describe, it, expect } from 'vitest'
import { seedDepthFromSparse, depthMapForImage } from './depthMap.js'

// A camera at the origin looking down +z (x = R·X + t, R = I, t = 0), 100 × 80 px.
const cam = {
  R: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t: [0, 0, 0],
  K: { fx: 100, fy: 100, cx: 50, cy: 40 },
}

describe('seedDepthFromSparse', () => {
  it('splats each point to its pixel and keeps the nearest where two land on one', () => {
    // Two points on the optical axis (pixel 50, 40): depth 5 in front, depth 9 behind it,
    // the farther one listed last (it used to win, as the last write).
    const pos = Float64Array.of(0, 0, 5, 0, 0, 9, 1, 0.8, 4)
    const { seedDepth } = seedDepthFromSparse(cam, pos, 100, 80)
    expect(seedDepth[40 * 100 + 50]).toBeCloseTo(5, 6)
    // (1, 0.8, 4) → pixel (75, 60).
    expect(seedDepth[60 * 100 + 75]).toBeCloseTo(4, 6)
    expect(seedDepth.filter((d) => d > 0)).toHaveLength(2)
  })

  it('skips points behind the camera or outside the image', () => {
    const pos = Float64Array.of(0, 0, -3, 100, 0, 1, 0, 0, 6, 0.1, 0, 6)
    const r = seedDepthFromSparse(cam, pos, 100, 80)
    expect(r.seeded).toBe(2)
  })

  it('pads the 5–95th percentile of the seed depths into the range', () => {
    const pos = new Float64Array(3 * 101)
    for (let i = 0; i <= 100; i++) pos.set([0.001 * i, 0, 10 + i / 10], 3 * i) // depths 10…20
    const { depthMin, depthMax } = seedDepthFromSparse(cam, pos, 100, 80)
    // 5th 10.5, 95th 19.5, padded by a quarter of the spread (2.25) either side.
    expect(depthMin).toBeCloseTo(8.25, 6)
    expect(depthMax).toBeCloseTo(21.75, 6)
  })
})

describe('the depth search with a region', () => {
  // A background at 60 to 100 ahead.
  const background = []
  for (let i = 0; i < 97; i++) {
    const z = 60 + (40 * i) / 96
    background.push((((i % 9) - 4) * z) / 20, (((i % 7) - 3) * z) / 20, z)
  }
  async function searchOf(points, region) {
    let searched
    const kernel = async (gray, w, h, K, sources, opts) => {
      searched = [opts.depthMin, opts.depthMax]
      return { depth: new Float32Array(w * h), cost: new Float32Array(w * h), w, h }
    }
    const ref = { gray: new Uint8Array(100 * 80), width: 100, height: 80, K: cam.K, cam }
    await depthMapForImage(ref, [], Float64Array.from(points), { region, planarPrior: false }, kernel)
    return searched
  }

  // A subject of 3 % of the points 10 to 12 ahead, before the background: the photo's own
  // percentiles leave the subject out.
  it('reaches a subject that the points behind it outnumber', async () => {
    const points = [...background, 0, 0, 10, 0.1, 0, 11, 0, 0.1, 12]
    expect(seedDepthFromSparse(cam, Float64Array.from(points), 100, 80).depthMin).toBeGreaterThan(12)
    const searched = await searchOf(points, { min: [-2, -2, 9], max: [2, 2, 13] })
    expect(searched[0]).toBeLessThanOrEqual(10)
    expect(searched[1]).toBeGreaterThanOrEqual(12)
    expect(searched[1]).toBeLessThanOrEqual(13)
  })

  it('starts in front of a camera inside the region, where no point of the region is seen', async () => {
    const [near, far] = await searchOf(background, { min: [-2, -2, -2], max: [2, 2, 13] })
    expect(near).toBeGreaterThan(0)
    expect([near < 1e-3, far]).toEqual([true, 13])
  })
})
