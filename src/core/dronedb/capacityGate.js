// Whether a step fits this computer, for a project that carries limits (the dataset link
// of a project that DroneDB opened: core/dronedb/launchRecord.js). The limits are the
// Hub's; this module holds no table of its own, only how a project is measured against
// them. A project without limits passes every check. Pure.

import { MESH_DEFAULTS, MESH_PRESETS } from '../defaults.user.js'

export const DETAILS = ['low', 'medium', 'high', 'ultra']
// Working pixels of a depth map per photo pixel.
export const DETAIL_SCALE = { low: 1 / 64, medium: 1 / 16, high: 1 / 4, ultra: 1 }

// The alignment works on the photos as they are: only their number limits it.
const ALIGNMENT_STEPS = new Set(['detect', 'match', 'sparse'])
// Measured map sizes this close to a detail are that detail (rounding of odd sides).
const SNAP = 0.1

const area = (p) => (p?.width > 0 && p?.height > 0 ? p.width * p.height : 0)

/**
 * The photos' number and pixels. A photo of unknown size counts as the largest known one;
 * `pixels` is null when no size is known.
 */
export function photoPixels(photos) {
  const largest = photos.reduce((m, p) => Math.max(m, area(p)), 0)
  const pixels = largest ? photos.reduce((sum, p) => sum + (area(p) || largest), 0) : null
  return { count: photos.length, pixels }
}

export const gigapixels = (pixels, scale) => (pixels * scale) / 1e9

export function nearestDetail(scale) {
  const distance = (d) => Math.abs(Math.log(scale / DETAIL_SCALE[d]))
  return DETAILS.reduce((best, d) => (distance(d) < distance(best) ? d : best))
}

/** The scale the depth maps were made at, from their sizes; null without maps. */
export function depthMapScale(maps, photos) {
  const byUuid = new Map(photos.map((p) => [p.uuid, p]))
  const ratios = maps
    .map((m) => area(m) / area(byUuid.get(m.uuid)))
    .filter((r) => Number.isFinite(r) && r > 0)
    .sort((a, b) => a - b)
  if (!ratios.length) return null
  const median = ratios[ratios.length >> 1]
  const exact = DETAIL_SCALE[nearestDetail(median)]
  return Math.abs(median / exact - 1) <= SNAP ? exact : median
}

/** The scale a Depth Maps run asks for: its quality, or its working size when set. */
export function askedDepthScale({ quality = 'medium', maxDim = null } = {}, photos) {
  if (!(maxDim > 0)) return DETAIL_SCALE[quality] ?? DETAIL_SCALE.medium
  const sized = photos.filter((p) => area(p))
  const total = sized.reduce((sum, p) => sum + area(p), 0)
  const working = sized.reduce((sum, p) => sum + area(p) * Math.min(1, maxDim / Math.max(p.width, p.height)) ** 2, 0)
  return total ? working / total : null
}

// Whether depth maps at `scale` are finer than the limits permit, whatever their number.
const isTooFine = (scale, { maxDetail }) => !!maxDetail && scale > DETAIL_SCALE[maxDetail] * (1 + SNAP)

/** The highest detail below `scale` whose depth maps stay within the limits, or null. */
export function fittingDetail(pixels, limits, scale) {
  const fits = (s) => s < scale && !isTooFine(s, limits) && gigapixels(pixels, s) <= limits.maxGigapixels
  return DETAILS.findLast((d) => fits(DETAIL_SCALE[d])) ?? null
}

/**
 * @param {object} p
 * @param {string} p.step detect, match, sparse, depth, dense, dem, ortho, mesh or texture
 * @param {object | null} p.limits { maxPhotos, maxGigapixels, maxDetail?, … }
 * @param {{ width?: number, height?: number }[]} p.photos the photos the project processes
 * @param {number | null} [p.scale] the depth maps' scale: the asked one for 'depth', that of
 *   the maps there are for the later steps; null when there is none to speak of
 * @returns null when the step fits, else { reason: 'photos', photos, maxPhotos } or
 *   { reason: 'gigapixels', gigapixels, maxGigapixels, detail, suggestedDetail } or
 *   { reason: 'detail', detail, maxDetail, suggestedDetail }: finer than was ever tried on
 *   such a computer, so refused also when the gigapixels fit
 */
export function capacityCheck({ step, limits, photos, scale = null }) {
  if (!limits) return null
  const { count, pixels } = photoPixels(photos)
  if (count > limits.maxPhotos) return { reason: 'photos', photos: count, maxPhotos: limits.maxPhotos }
  if (ALIGNMENT_STEPS.has(step) || scale == null || !pixels) return null
  const w = gigapixels(pixels, scale)
  const detail = nearestDetail(scale)
  const suggestedDetail = fittingDetail(pixels, limits, scale)
  if (w > limits.maxGigapixels) {
    return { reason: 'gigapixels', gigapixels: w, maxGigapixels: limits.maxGigapixels, detail, suggestedDetail }
  }
  return isTooFine(scale, limits) ? { reason: 'detail', detail, maxDetail: limits.maxDetail, suggestedDetail } : null
}

/**
 * The values a project with limits starts its dialogs on, by dialog id. An opened project
 * has no detail of its own in the limits, and keeps the one it has.
 */
export function dialogStartSettings(limits) {
  if (!limits) return {}
  const { leafSpacings, maxTriangles } = MESH_DEFAULTS
  return {
    ...(limits.detail ? { 'depth-maps': { quality: limits.detail } } : {}),
    ...(limits.meshQuality
      ? { mesh: { depth: 0, leafSpacings, maxTriangles, ...MESH_PRESETS[limits.meshQuality] } }
      : {}),
  }
}

/** The same for a new workflow block (console, scripts, builder), by block type. */
export function blockStartSettings(limits) {
  if (!limits) return {}
  return {
    ...(limits.detail ? { 'compute-depth': { quality: limits.detail } } : {}),
    // The preset name alone: its values apply when the run is resolved, and a preset
    // named later replaces them.
    ...(limits.meshQuality ? { 'gen-mesh': { preset: limits.meshQuality } } : {}),
  }
}
