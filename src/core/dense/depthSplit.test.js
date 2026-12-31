import { describe, it, expect } from 'vitest'
import { contiguousChunks, depthWorkerCount, filterSplit, joinDepthParts, mergeDepthSummaries } from './depthSplit.js'

it('uses the pool, but keeps a few maps per worker and stays in the memory budget', () => {
  const base = { poolSize: 8, budget: 6e9, perWorkerBytes: 50e6 }
  expect(depthWorkerCount({ ...base, n: 42 })).toBe(8)
  expect(depthWorkerCount({ ...base, n: 10 })).toBe(2)
  expect(depthWorkerCount({ ...base, n: 3 })).toBe(1)
  expect(depthWorkerCount({ ...base, n: 42, perWorkerBytes: 2e9 })).toBe(3)
  expect(depthWorkerCount({ ...base, n: 42, perWorkerBytes: 9e9 })).toBe(1)
})

it('splits indices into contiguous chunks that cover each index once', () => {
  const chunks = contiguousChunks(10, 3)
  expect(chunks).toEqual([
    [0, 1, 2],
    [3, 4, 5],
    [6, 7, 8, 9],
  ])
  expect(contiguousChunks(2, 1)).toEqual([[0, 1]])
})

it("merges the workers' summaries as one run would report them", () => {
  const part = (nMaps, ms, extra = {}) => ({
    summary: {
      nMaps,
      backend: 'wasm',
      gpuFallbacks: 0,
      projectedPeakBytes: 100,
      budgetBytes: 1000,
      settings: { maxDim: 600 },
      ...extra,
    },
    perImage: ms.map((t) => ({ ms: t, coveragePct: 90, costMedian: 0.2 })),
  })
  const merged = mergeDepthSummaries([part(2, [10, 30]), part(1, [20])], { totalMs: 35, nImages: 3 })
  expect(merged).toMatchObject({
    nMaps: 3,
    nImages: 3,
    workers: 2,
    backend: 'wasm',
    totalMs: 35,
    medianMsPerImage: 20,
    projectedPeakBytes: 200,
    budgetBytes: 2000,
    settings: { maxDim: 600 },
  })
})

it('joins the parts of one pass, run one after another: counts summed, the most of the memory', () => {
  const part = (nMaps, ms, peak) => ({
    summary: { nMaps, nImages: nMaps + 1, totalMs: 10, projectedPeakBytes: peak, budgetBytes: 1000, inFlight: 1 },
    perImage: ms.map((v) => ({ ms: v })),
    loopShare: nMaps / 10,
  })
  const joined = joinDepthParts([part(2, [10, 30], 300), part(1, [20], 100)])
  expect(joined.summary).toMatchObject({
    nMaps: 3,
    nImages: 3,
    totalMs: 20,
    medianMsPerImage: 20,
    projectedPeakBytes: 300,
    budgetBytes: 1000,
    workers: 1,
  })
  expect([joined.perImage.length, joined.loopShare]).toEqual([3, 0.1])
})

describe('filterSplit', () => {
  const GB = 1e9
  it.each([
    // 58 film maps of 27 MP: by maps (58 / 16), every candidate plane kept.
    ['by the maps', { n: 58, planeBytes: 108e6, budget: 16 * GB }, { workers: 3, cacheBytes: 12 * 108e6 }],
    // Maps of 45 MP photos at High and a budget of 4 GiB: fewer planes kept before fewer workers.
    ['by the pool', { n: 224, views: 36, planeBytes: 45e6, budget: 4 * 2 ** 30 }, { workers: 8 }],
    // Maps of 29,900 px: as many workers as hold a map and one plane kept.
    ['by the memory', { n: 40, planeBytes: 1.77 * GB, budget: 32 * GB }, { workers: 2 }],
  ])('takes workers %s, and keeps planes in what they leave', (_, over, want) => {
    const args = { views: 12, poolSize: 8, ...over }
    const got = filterSplit(args)
    expect(got).toMatchObject(want)
    expect(got.cacheBytes).toBeGreaterThanOrEqual(args.planeBytes)
    expect(got.workers * got.perWorker).toBeLessThanOrEqual(args.budget)
  })
  it('runs on one worker with one plane kept where not even that fits', () => {
    const got = filterSplit({ n: 40, views: 12, planeBytes: 1.77 * GB, budget: 1 * GB, poolSize: 8 })
    expect(got).toMatchObject({ workers: 1, cacheBytes: 1.77 * GB })
  })
})
