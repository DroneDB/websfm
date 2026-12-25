// What is checked about a project file of a dataset before it is downloaded: whether this
// computer was tested with a project of that size, and whether the browser has room for
// it. The limits are those the Hub sends with a launch; WebSfM has no table of its own.
import { DEPTH_QUALITY_ORDER, qualityToMaxDim } from '../dense/depthMap.js'

// A side long enough that rounding the working size does not show.
const PROBE_SIDE = 8000

/** Pixels of the depth maps per pixel of the photos, at a detail (depth-map quality). */
const workingShare = (detail) => (qualityToMaxDim(detail ?? 'medium', PROBE_SIDE) / PROBE_SIDE) ** 2

/**
 * @param {{ photos: number, megapixels: number, detail: string|null }} summary
 *   of data/dronedb.json
 * @param {{ maxPhotos: number, maxGigapixels: number, maxDetail?: string }} limits of
 *   the launch record
 * @returns {{ limit: 'photos'|'pixels'|'detail', value: number|string, max: number|string }[]}
 *   the limits the project is over; pixels are the working megapixels of all photos
 *   together
 */
export function exceededLimits(summary, limits) {
  const over = []
  if (summary.photos > limits.maxPhotos) over.push({ limit: 'photos', value: summary.photos, max: limits.maxPhotos })
  const value = summary.megapixels * workingShare(summary.detail)
  const max = limits.maxGigapixels * 1000
  if (value > max) over.push({ limit: 'pixels', value: Math.round(value), max: Math.round(max) })
  // A higher detail has a lower place in the order, which starts at the highest.
  const [detail, highest] = [summary.detail, limits.maxDetail].map((d) => DEPTH_QUALITY_ORDER.indexOf(d))
  if (detail >= 0 && highest >= 0 && detail < highest)
    over.push({ limit: 'detail', value: summary.detail, max: limits.maxDetail })
  return over
}

/** Chromium never reports much more free storage than 10 GB, so from here on it says nothing. */
export const CAPPED_STORAGE_BYTES = 9.5e9

/**
 * Whether the browser has too little storage for a download of `bytes`.
 * @param {number} bytes
 * @param {{ free: number|null, capped: boolean }} storage `free` null when not reported;
 *   `capped` for a browser that reports a bounded free storage
 */
export function storageTooSmall(bytes, { free, capped }) {
  if (free === null || (capped && free >= CAPPED_STORAGE_BYTES)) return false
  return bytes > free
}
