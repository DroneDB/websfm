// Stage A over the worker pool (stores/reconstruction/depthRun.js). On the CPU path each
// depth map is one single-threaded WASM PatchMatch, so a run spreads its images over
// the pool's workers, each with its share of the memory budget. On the GPU one worker
// feeds the device, which is the bottleneck there.

import { upperMedian } from '../stats.js'
/**
 * How many workers to split `n` depth maps over: at most `poolSize`, at least
 * `minPerWorker` maps each (a worker re-decodes the source photos its neighbours'
 * chunks also use), and no more than `budget` holds when each worker peaks at
 * `perWorkerBytes`.
 */
export function depthWorkerCount({ n, poolSize, budget, perWorkerBytes, minPerWorker = 4 }) {
  const byWork = Math.floor(n / minPerWorker)
  const byMemory = perWorkerBytes > 0 ? Math.floor(budget / perWorkerBytes) : poolSize
  return Math.max(1, Math.min(poolSize, byWork, byMemory))
}

/**
 * How the cross-view depth filter splits `n` maps (core/dense/geomFilter.js): each worker
 * judges one reference at a time, holding its depth and cost (8 B/px), its mask (1 B/px), its
 * counts (4 B/px), while it follows the two-photo depths a queue of up to 4 B/px, and one
 * candidate depth plane (4 B/px) in use. `planeBytes` is the largest map's depth plane; the 1.25
 * leaves room for the reads. At most `poolSize` workers, at least `mapsPerWorker` maps each.
 * What they leave of `budget` keeps planes for the next reference (`cacheBytes` a worker): at
 * least one, at most those of its `views` candidates. A worker is worth more than kept planes:
 * for maps of 10 MP with 36 candidates, on four cores of two threads, eight workers with one
 * plane kept took 43 s, four with all of them 48 s and one 130 s.
 * → { workers, perWorker, cacheBytes }
 */
export function filterSplit({ n, views, planeBytes, budget, poolSize, mapsPerWorker = 16 }) {
  const SPARE = 1.25
  const fixed = 5.25 * planeBytes
  const byMemory = Math.floor(budget / Math.max(1, SPARE * (fixed + planeBytes)))
  const workers = Math.max(1, Math.min(poolSize, Math.floor(n / mapsPerWorker), byMemory))
  const cacheBytes = Math.floor(Math.max(planeBytes, Math.min(views * planeBytes, budget / workers / SPARE - fixed)))
  return { workers, perWorker: SPARE * (fixed + cacheBytes), cacheBytes }
}

/**
 * `n` indices in `parts` contiguous chunks of near-equal size. Contiguous, because
 * neighbouring captures share source views, so each worker decodes fewer photos.
 */
export function contiguousChunks(n, parts) {
  return Array.from({ length: parts }, (_, w) => {
    const a = Math.floor((w * n) / parts),
      b = Math.floor(((w + 1) * n) / parts)
    return Array.from({ length: b - a }, (_, k) => a + k)
  })
}

// The upper median, or null for no values.
const median = (vals) => (vals.length ? upperMedian(vals) : null)

/**
 * One Stage A summary from the workers' results (`{ summary, perImage }` each), as a
 * single worker would have reported it: counts summed, medians over every image,
 * the wall time of the whole run, and the peak memory of all workers together.
 */
export function mergeDepthSummaries(parts, { totalMs, nImages }) {
  const per = parts.flatMap((p) => p.perImage ?? [])
  const sums = (key) => parts.reduce((s, p) => s + (p.summary?.[key] ?? 0), 0)
  const fallbacks = sums('gpuFallbacks')
  const startedOnGpu = parts.some((p) => p.summary?.backend?.startsWith('gpu'))
  return {
    ...parts[0].summary,
    nMaps: sums('nMaps'),
    nImages,
    backend: startedOnGpu ? (fallbacks ? 'gpu→wasm' : 'gpu') : 'wasm',
    gpuFallbacks: fallbacks,
    workers: parts.length,
    medianMsPerImage: median(per.map((p) => p.ms)),
    totalMs,
    medianCoveragePct: median(per.map((p) => p.coveragePct)),
    medianCostMedian: median(per.map((p) => p.costMedian)),
    projectedPeakBytes: sums('projectedPeakBytes'),
    budgetBytes: sums('budgetBytes'),
  }
}

/**
 * The parts of one pass over the depth maps, run one after another (a run that went back to
 * the GPU ends a pass early and runs the rest), as one result: counts summed, medians over
 * every image, and the most memory and maps in flight of any part.
 */
export function joinDepthParts(parts) {
  if (parts.length === 1) return parts[0]
  const most = (key) => Math.max(...parts.map((p) => p.summary?.[key] ?? 0))
  const totalMs = parts.reduce((s, p) => s + (p.summary?.totalMs ?? 0), 0)
  return {
    maps: [],
    summary: {
      ...mergeDepthSummaries(parts, { totalMs, nImages: parts[0].summary?.nImages }),
      workers: most('workers') || 1,
      inFlight: most('inFlight') || 1,
      projectedPeakBytes: most('projectedPeakBytes'),
      budgetBytes: most('budgetBytes'),
    },
    perImage: parts.flatMap((p) => p.perImage ?? []),
    loopShare: parts.at(-1).loopShare,
  }
}
