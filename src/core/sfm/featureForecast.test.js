import { describe, expect, it } from 'vitest'
import { DETECT_SIFT_DEFAULTS } from '../defaults.user.js'
import { featureCheck, forecastKeypoints, mostKeypoints } from './featureForecast.js'

const GiB = 1024 ** 3
const photos = (n, change = {}) => Array.from({ length: n }, () => ({ width: 4000, height: 3000, ...change }))
const check = (list, roomGiB, settings = DETECT_SIFT_DEFAULTS) =>
  featureCheck(list, settings, { roomBytes: roomGiB * GiB, heapLimitBytes: 4 * GiB })

describe('the features Sparse Model will have to take', () => {
  // [photos, GiB a step may use, fits]: what Sparse Model's own plan decided in complete runs.
  it.each([
    [500, 3.33, true],
    [2000, 6.67, true],
    [3440, 16, true],
    [7169, 16, false],
  ])('%i photos in %s GiB: %s, as the runs did', (n, room, fits) => {
    expect(check(photos(n), room) === null).toBe(fits)
  })

  it('offers the highest cap that fits, and none where no number of keypoints does', () => {
    const verdict = check(photos(7169), 16)
    expect(verdict).toMatchObject({ reason: 'features', keypoints: 7169 * 8500 })
    expect(verdict.maxKeypoints).toBeLessThan(verdict.keypoints)
    const withCap = (maxKeypoints) => check(photos(7169), 16, { ...DETECT_SIFT_DEFAULTS, maxKeypoints })
    expect(withCap(verdict.suggestedCap)).toBeNull()
    expect(withCap(verdict.suggestedCap + 100)).not.toBeNull()
    expect(check(photos(60_000), 16).suggestedCap).toBeNull()
  })

  it('counts the keypoints a photo keeps, and the cap a photo gets by its size', () => {
    expect(check(photos(7169, { keypoints: 3000 }), 16)).toBeNull()
    const close = { ...DETECT_SIFT_DEFAULTS, sceneType: 'object' }
    expect(forecastKeypoints([{ width: 6000, height: 4000 }], close)).toBeGreaterThan(30_000)
    expect(forecastKeypoints([{ width: null, height: null }], close)).toBe(8500)
  })

  it('takes more with a larger budget', () => {
    const most = [5, 10, 24].map((memBudgetGb) => mostKeypoints({ memBudgetGb, perPhoto: 8500 }))
    expect(most).toEqual([...most].sort((a, b) => a - b))
    expect(most[0]).toBeGreaterThan(500 * 8500)
    expect(mostKeypoints({ memBudgetGb: 5, perPhoto: 8500, knowsHeap: false })).toBeLessThan(most[0])
  })
})
