// Whether the features of these photos will fit Sparse Model, asked before they are
// detected: its own memory plan (memBudget.js) refuses what does not fit, but it needs the
// matches, so it speaks only after detection and matching, hours into a large project. The
// plan is the same here; the counts it takes are forecast from the photos and the keypoint
// cap. What is limited are the features: with a lower cap the same photos fit. Pure.

import { DETECT_SIFT_DEFAULTS } from '../defaults.user.js'
import { workingBytesFor } from '../memLedger.js'
import { detectSize, resolveDetectKeypoints, resolveDetectMaxDim } from '../features/detectResolution.js'
import { planSparseRun, projectSparsePeakBreakdownBytes, sparseIsolateDecisions } from './memBudget.js'

const GiB = 1024 ** 3

// What detection and matching give, from runs of 400 to 7,169 aerial photos at the default
// cap of 10,000 keypoints. Between the runs the shares differ, so this is an estimate.
export const FEATURE_FORECAST = {
  // Keypoints of a photo as a share of its cap: 0.82 to 0.94.
  capShare: 0.85,
  // Matches for each keypoint of the project: 0.77 to 1.11.
  matchesPerKeypoint: 1,
  // Keypoints that are in some match, the observations of the model: 0.41 to 0.63.
  matchedShare: 0.5,
  // Keypoints of a track, one point of the model: 4.0 to 6.3.
  trackLength: 5.5,
}

// The cap is set in steps of 100, from 100 (settingRanges.js).
const CAP_STEP = 100

// The largest whole number from 1 to `most` that `fits`, which holds up to some number and
// not past it; 0 when 1 does not fit.
function largest(most, fits) {
  let low = 0
  let high = most + 1
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2)
    if (fits(middle)) low = middle
    else high = middle
  }
  return low
}

/**
 * The keypoints these photos will have.
 * @param {{ width?: number, height?: number, keypoints?: number | null }[]} photos
 *   `keypoints`: those of a photo that keeps the ones it has
 * @param {object} settings of Detect Features, with `sceneType`
 */
export function forecastKeypoints(photos, settings) {
  return photos.reduce((sum, { width, height, keypoints }) => {
    if (keypoints != null) return sum + keypoints
    const { maxDim } = resolveDetectMaxDim(Math.max(width || 0, height || 0), settings)
    const size = width > 0 && height > 0 ? detectSize(width, height, maxDim) : null
    return sum + resolveDetectKeypoints(size, settings).maxKeypoints * FEATURE_FORECAST.capShare
  }, 0)
}

/**
 * Whether Sparse Model takes so many keypoints. Guided track extension does not count: the
 * run goes ahead without it when it does not fit.
 * @param {{ keypoints: number, images: number }} counts
 * @param {{ roomBytes: number, heapLimitBytes?: number | null }} memory `roomBytes`: what a
 *   step may use; `heapLimitBytes`: the heap of one isolate, null where the browser hides it
 */
export function sparseTakes({ keypoints, images }, { roomBytes, heapLimitBytes = null }) {
  const { matchesPerKeypoint, matchedShare, trackLength } = FEATURE_FORECAST
  const observations = Math.ceil(keypoints * matchedShare)
  return planSparseRun({
    guided: false,
    project: () =>
      projectSparsePeakBreakdownBytes({
        keypointCount: keypoints,
        matchCount: keypoints * matchesPerKeypoint,
        imageCount: images,
        census: { observations, tracks: Math.ceil(observations / trackLength) },
      }),
    decide: (peak) => sparseIsolateDecisions(peak, { roomBytes, usedHeapBytes: 0, heapLimitBytes }),
    roomBytes,
  }).safe
}

/**
 * @param {Parameters<typeof forecastKeypoints>[0]} photos all that Sparse Model will take
 * @param {object} settings of Detect Features
 * @param {Parameters<typeof sparseTakes>[1]} memory
 * @returns null when the features fit, else { reason: 'features', keypoints, maxKeypoints,
 *   suggestedCap }: the forecast, the most for these photos, and the highest cap that fits
 *   (null when none does)
 */
export function featureCheck(photos, settings, memory) {
  const images = photos.length
  const takes = (keypoints) => sparseTakes({ keypoints, images }, memory)
  const keypoints = Math.round(forecastKeypoints(photos, settings))
  if (takes(keypoints)) return null
  const withCap = (cap) => forecastKeypoints(photos, { ...settings, maxKeypoints: cap })
  const cap = largest(Math.floor((settings.maxKeypoints ?? DETECT_SIFT_DEFAULTS.maxKeypoints) / CAP_STEP), (n) =>
    takes(withCap(n * CAP_STEP)),
  )
  return {
    reason: 'features',
    keypoints,
    maxKeypoints: largest(keypoints, takes),
    suggestedCap: cap ? cap * CAP_STEP : null,
  }
}

// The heap of a Chromium renderer or worker on a desktop computer. Firefox and Safari do not
// tell theirs, and then the plan holds everything to a share of the step's memory.
const CHROMIUM_HEAP_BYTES = 4 * GiB

/**
 * The most keypoints of a project that starts with a tab budget of `memBudgetGb`, in photos
 * of `perPhoto` keypoints each: for a host that says before the launch what fits.
 * `knowsHeap`: false for a browser that does not tell its heap.
 */
export function mostKeypoints({ memBudgetGb, perPhoto, knowsHeap = true }) {
  const roomBytes = workingBytesFor(memBudgetGb * GiB)
  const memory = { roomBytes, heapLimitBytes: knowsHeap ? CHROMIUM_HEAP_BYTES : null }
  return largest(1e9, (keypoints) => sparseTakes({ keypoints, images: keypoints / perPhoto }, memory))
}
