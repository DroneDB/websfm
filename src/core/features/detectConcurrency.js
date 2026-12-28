// Conservative scheduling estimate, not a measurement of browser peak memory.
// Allow room for the SIFT pyramid/scratch arrays and full-size image decoding.
import { PAIR_ORDER_BYTES } from './descriptorCache.js'
import { resolveDetectMaxDim } from './detectResolution.js'
import { isLearnedDetector } from './learnedDetectors.js'
import { siftNeedsTiles, plannedTileSize } from './detectPlan.js'

// Without a machine budget: a quarter of the reported device memory, at most 1 GB.
// `navigator.deviceMemory` reads at most 8, so this caps every machine at 1 GB in
// total, which ran native-resolution SIFT on South Building one image at a time.
const fallbackBudget = (deviceMemoryGB) => Math.min(1024, deviceMemoryGB > 0 ? deviceMemoryGB * 256 : 512) * 1024 ** 2

// A photo can have no size after its import too: its header does not say it, and it may decode
// all the same, at any size. What it needs cannot be planned, so it is never beside another job.
export const isSized = ({ meta }) => meta?.width > 0 && meta?.height > 0

/** The photos that can be detected side by side, and those that each run alone. */
export function splitBySize(images) {
  return { sized: images.filter(isSized), unsized: images.filter((image) => !isSized(image)) }
}

// The largest of the jobs, `bytesOf(width, height)` each; 0 when a photo's size is not known.
function largestJob(images, bytesOf) {
  if (!images.every(isSized)) return 0
  return images.reduce((largest, { meta }) => Math.max(largest, bytesOf(meta.width, meta.height)), 0)
}

// What one detection job holds: the photo decoded (8 B a pixel of it) and the SIFT pyramid
// (80 B a pixel at the detection size), of one tile where the photo is detected in tiles.
// 0 when a photo's size is not known.
export function detectionJobBytes(images, settings) {
  return largestJob(images, (w, h) => {
    const maxDim = resolveDetectMaxDim(Math.max(w, h), settings).maxDim
    const scale = Math.min(1, maxDim > 0 ? maxDim / Math.max(w, h) : 1)
    const tiled = (settings.tiling ?? 'off') !== 'off' || siftNeedsTiles(w, h, settings)
    const tile = tiled
      ? plannedTileSize({ ...settings, tiling: settings.tiling === 'manual' ? 'manual' : 'auto' }).size
      : 0
    const searched = Math.min(w * h * scale * scale, tile > 0 ? tile * tile : Infinity)
    return w * h * 8 + 80 * searched
  })
}

// `settings.memBudgetBytes` is what the step may hold (core/memLedger.js), injected at
// run() as dense and DEM take theirs; the jobs together must fit it. Each job runs in its
// own worker, so they never share wasm memory. Within the budget every worker of the pool
// takes a job: a fixed cap of four (from when the budget was at most 1 GB) left half of an
// 8-worker pool idle, quarry 347 detected in 161 s instead of 86 s.
export function detectionConcurrency(images, settings, poolSize, deviceMemoryGB = null) {
  if (isLearnedDetector(settings.detector) || !images.length) return 1
  const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : fallbackBudget(deviceMemoryGB)
  const job = detectionJobBytes(images, settings)
  if (!job) return 1
  return Math.max(1, Math.min(poolSize, images.length, Math.floor(budget / job)))
}

// Fiducial detection decodes every scan at full resolution (the native refine
// crops from the bitmap), so its peak is the decoded RGBA plus decode transients —
// ~8 B/px, i.e. ~780 MB for a 97 MP film scan — not the SIFT pyramid. Each scan runs
// in its own worker, and the jobs together must fit the machine compute budget, as SIFT
// batches do: on the 1 GB fallback alone, any scan over ~67 MP ran one at a time
// however much memory the machine had.
export function fiducialDetectionConcurrency(images, poolSize, { memBudgetBytes = 0, deviceMemoryGB = null } = {}) {
  const budget = memBudgetBytes > 0 ? memBudgetBytes : fallbackBudget(deviceMemoryGB)
  const job = fiducialJobBytes(images)
  return job ? Math.max(1, Math.min(poolSize, images.length, Math.floor(budget / job))) : 1
}

/** What one scan being searched holds; 0 when a scan's size is not known. */
export const fiducialJobBytes = (images) => largestJob(images, (w, h) => w * h * 8)

// A pair being matched holds both photos' descriptors in a worker: as posted, widened to
// floats, and copied into the matcher's memory, which keeps widened bytes a second time as
// 16-bit integers. That is 11 bytes a value for the stored bytes (1 + 4 + 4 + 2), and one
// more for the best matches so far and what the last copy grows the heap by; floats take
// less (4 + 4).
const MATCH_BYTES_PER_VALUE = 12

/**
 * Brute-force matching within `roomBytes`: the page's descriptor cache (`cacheBytes` at
 * most, and no more than every photo's descriptors), and beside it as many pairs at once
 * as fit, up to `wanted`. Pairs are matched apart, so their number changes no result.
 *   images: records with kpCount, descDim and detector
 *   orderPairs: the pairs whose order a GPU run's worker keeps (core/features/descriptorCache.js)
 * → { concurrency, bytes }
 */
export function matchingConcurrency(images, { wanted, cacheBytes, roomBytes, orderPairs = 0 }) {
  let all = 0
  const values = images.map((img) => {
    const n = (img.kpCount ?? 0) * (img.descDim ?? 128)
    all += n * (isLearnedDetector(img.detector ?? 'sift') ? 4 : 1)
    return n
  })
  values.sort((a, b) => b - a)
  const pair = ((values[0] ?? 0) + (values[1] ?? 0)) * MATCH_BYTES_PER_VALUE
  // Held for the whole run, whatever is in flight.
  const held = Math.min(cacheBytes, all) + orderPairs * PAIR_ORDER_BYTES
  const fit = pair > 0 ? Math.floor((roomBytes - held) / pair) : wanted
  const concurrency = Math.max(1, Math.min(wanted, fit))
  return { concurrency, bytes: held + concurrency * pair }
}
