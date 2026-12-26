import { describe, expect, it } from 'vitest'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { planLeftOut } from './leftout.mjs'
import { repeatability } from './repeatability.mjs'
import { applyHomography, randomHomography, warpPhoto } from './warps.mjs'

const [width, height] = [640, 480]
const H = randomHomography(5, width, height)
const rand = seededRandom(9)
const source = Array.from({ length: 400 }, () => [rand() * width, rand() * height])
const warps = [{ source: 'a.jpg', warped: 'a_warp1.png', H, width, height }]
const found = (dx, share = 1) =>
  new Map([
    ['a.jpg', source],
    [
      'a_warp1.png',
      source
        .filter((_, i) => i < share * source.length)
        .map(([x, y]) => applyHomography(H, x, y))
        .map(([x, y]) => [x + dx, y]),
    ],
  ])

describe('keypoint repeatability', () => {
  it.each([
    ['the same keypoints', found(0), 99.9, 100],
    // A few cross the border of the shared part.
    ['2 px off', found(2), 97, 100],
    ['5 px off', found(5), 0, 5],
  ])('%s', (_, keypoints, least, most) => {
    const out = repeatability(warps, keypoints)
    expect(out.repeatabilityPct).toBeGreaterThanOrEqual(least)
    expect(out.repeatabilityPct).toBeLessThanOrEqual(most)
  })

  it('refuses a photo with no keypoints', () => {
    expect(() => repeatability(warps, new Map([['a.jpg', source]]))).toThrow(/no keypoints for "a_warp1.png"/)
  })

  it('warps the same way every time, and not at all by the identity', () => {
    const photo = { width: 40, height: 30, data: Buffer.from(Array.from({ length: 3600 }, (_, i) => (i * 7) % 256)) }
    expect(warpPhoto(photo, [1, 0, 0, 0, 1, 0, 0, 0, 1]).data.equals(photo.data)).toBe(true)
    const seeded = () => warpPhoto(photo, randomHomography(3, 40, 30)).data
    expect(seeded().equals(seeded())).toBe(true)
  })
})

describe('photos left out', () => {
  const names = Array.from({ length: 77 }, (_, i) => `p${String(i).padStart(3, '0')}.jpg`)
  it('leaves each photo out at most once over the variants, the same way for one seed', () => {
    const plan = planLeftOut(names, { seed: 3 })
    const all = plan.variants.flatMap((v) => v.exclude)
    expect(plan.variants).toHaveLength(8)
    expect(plan.variants.every((v) => v.exclude.length === 4)).toBe(true)
    expect(new Set(all).size).toBe(32)
    expect(planLeftOut([...names].reverse(), { seed: 3 })).toEqual(plan)
    expect(planLeftOut(names, { seed: 4 })).not.toEqual(plan)
  })
  it('refuses a set too small for the variants', () => {
    expect(() => planLeftOut(names.slice(0, 7))).toThrow(/8 photos/)
  })
})
