import { describe, expect, it } from 'vitest'
import { detectionConcurrency, fiducialDetectionConcurrency, matchingConcurrency } from './detectConcurrency.js'
const images = (size, n = 10) => Array.from({ length: n }, () => ({ meta: { width: size, height: size } }))
it('bounds SIFT concurrency by the pool, image count and estimated decode/pyramid memory', () => {
  expect(detectionConcurrency(images(1200), { maxDim: 1200 }, 8)).toBe(4)
  expect(detectionConcurrency(images(1200), { maxDim: 1200 }, 2)).toBe(2)
  expect(detectionConcurrency(images(1200, 1), {}, 8)).toBe(1)
  expect(detectionConcurrency(images(10000), { maxDim: 5000 }, 8)).toBe(1)
  expect(detectionConcurrency([{}], {}, 8)).toBe(1)
  expect(detectionConcurrency(images(1200), { detector: 'superpoint' }, 8)).toBe(1)
})

it('sizes SIFT concurrency to the machine compute budget when one is given', () => {
  // South Building at native resolution: ~620 MB per job.
  const sb = Array.from({ length: 10 }, () => ({ meta: { width: 3072, height: 2304 } }))
  expect(detectionConcurrency(sb, { maxDim: 3200 }, 8, 8)).toBe(1) // the 1 GB fallback
  expect(detectionConcurrency(sb, { maxDim: 3200, memBudgetBytes: 6 * 1024 ** 3 }, 8, 8)).toBe(8) // the pool, not the budget
  expect(detectionConcurrency(sb, { maxDim: 3200, memBudgetBytes: 3 * 1024 ** 3 }, 8, 8)).toBe(5) // 3 GB / 594 MB
  expect(detectionConcurrency(sb, { maxDim: 3200, memBudgetBytes: 1.5 * 1024 ** 3 }, 8, 8)).toBe(2)
  expect(detectionConcurrency(sb, { maxDim: 3200, memBudgetBytes: 6 * 1024 ** 3 }, 3, 8)).toBe(3) // the pool
  // Detected in tiles, a job holds the photo and one tile's pyramid, not the whole one.
  const tiled = { maxDim: 3200, tiling: 'manual', tileSize: 1024 }
  expect(detectionConcurrency(sb, { ...tiled, memBudgetBytes: 1.5 * 1024 ** 3 }, 8, 8)).toBe(8) // 140 MB
})

describe('matchingConcurrency', () => {
  const MiB = 2 ** 20
  // 20,000 keypoints of 128 bytes: 2.4 MiB a photo, 59 MiB a pair being matched.
  const block = (n) => Array.from({ length: n }, () => ({ kpCount: 20_000 }))
  const pair = 2 * 20_000 * 128 * 12
  it.each([
    ['77 photos, 16 GB for the step', 77, 16_384, 8, 77 * 2_560_000 + 8 * pair],
    ['248 photos, 16 GB for the step', 248, 16_384, 8, 248 * 2_560_000 + 8 * pair],
    ['more descriptors than the cache keeps', 2000, 16_384, 8, 2048 * MiB + 8 * pair],
    ['room for three pairs beside the cache', 77, 370, 3, 77 * 2_560_000 + 3 * pair],
    ['room for none: one', 77, 100, 1, 77 * 2_560_000 + pair],
    // A GPU run's worker keeps the order of the pairs, here 16 MB beside the cache.
    ['the pair order takes room of its own', 77, 330, 2, 77 * 2_560_000 + 500_000 * 32 + 2 * pair, 500_000],
  ])('%s', (_, photos, roomMiB, concurrency, bytes, orderPairs) => {
    const plan = matchingConcurrency(block(photos), {
      wanted: 8,
      cacheBytes: 2048 * MiB,
      roomBytes: roomMiB * MiB,
      orderPairs,
    })
    expect(plan).toEqual({ concurrency, bytes })
  })
})

describe('fiducialDetectionConcurrency', () => {
  const img = (w, h) => ({ meta: { width: w, height: h } })
  const scans = (w, h, n = 10) => Array.from({ length: n }, () => img(w, h))
  it('runs full-resolution film scans one at a time on the 1 GB fallback', () => {
    expect(fiducialDetectionConcurrency(scans(11000, 8800, 2), 8, { deviceMemoryGB: 8 })).toBe(1)
  })
  it('sizes film scans to the machine compute budget when one is given', () => {
    // 11,000 × 8,800 px at 8 B/px: 774 MB per scan.
    const GiB = 1024 ** 3
    expect(fiducialDetectionConcurrency(scans(11000, 8800), 8, { memBudgetBytes: 4 * GiB })).toBe(5) // 4 GiB / 774 MB
    expect(fiducialDetectionConcurrency(scans(11000, 8800), 8, { memBudgetBytes: 24 * GiB })).toBe(8) // the pool
    expect(fiducialDetectionConcurrency(scans(11000, 8800, 3), 8, { memBudgetBytes: 24 * GiB })).toBe(3) // the scans
    expect(fiducialDetectionConcurrency(scans(11000, 8800), 8, { memBudgetBytes: 0.5 * GiB })).toBe(1) // never below one
  })
  it('lets small scans use the whole pool', () => {
    // 3,000 × 2,400 px: 58 MB per scan, 18 in the 1 GB fallback.
    expect(fiducialDetectionConcurrency(scans(3000, 2400), 8, { deviceMemoryGB: 8 })).toBe(8)
  })
})

// 6,000 × 4,000 px: 499 MB a photo to detect at 2,400 px, 192 MB a scan to search.
describe('photos of unknown size', () => {
  const known = { meta: { width: 6000, height: 4000 } }
  const small = { meta: { width: 1200, height: 800 } }
  const unread = { meta: null }
  const memBudgetBytes = 2e9
  it.each([
    { what: 'one among known ones', images: [known, small, unread, small, small, small], detect: 4, search: 6 },
    { what: 'the first', images: [unread, known, small, small, small, small], detect: 4, search: 6 },
    { what: 'one with no width', images: [known, { meta: { width: 0, height: 4000 } }, known], detect: 3, search: 3 },
    { what: 'every one', images: [unread, { meta: {} }], detect: 1, search: 1 },
  ])('$what: planned as the largest known', ({ images, detect, search }) => {
    expect(detectionConcurrency(images, { maxDim: 2400, memBudgetBytes }, 8)).toBe(detect)
    expect(fiducialDetectionConcurrency(images, 8, { memBudgetBytes })).toBe(search)
  })
})
