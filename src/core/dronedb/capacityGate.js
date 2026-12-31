// Whether a step fits this computer, for a project that carries limits (the dataset link
// of a project that DroneDB opened: core/dronedb/launchRecord.js). The limits are the
// Hub's; this module holds no table of its own, only how a project is measured against
// them: by the pixels of all depth maps together, never by a number of photos. A project
// without limits passes every check. Pure.
//
// A detail's scale is the share of its pixels that a map of the largest photo has; its long
// side holds the maps of all photos, so a smaller photo keeps a larger share. The largest
// photo is that of the whole project, also when only a part of its photos gets maps: Depth
// Maps takes its working size from there.

import { MESH_DEFAULTS, MESH_PRESETS } from '../defaults.user.js'

export const DETAILS = ['low', 'medium', 'high', 'ultra']
// Working pixels of a depth map per photo pixel.
export const DETAIL_SCALE = { low: 1 / 64, medium: 1 / 16, high: 1 / 4, ultra: 1 }

// The steps before there are depth maps to measure.
const ALIGNMENT_STEPS = new Set(['detect', 'match', 'sparse'])
// Measured map sizes this close to a detail are that detail (rounding of odd sides).
const SNAP = 0.1

const area = (p) => (p?.width > 0 && p?.height > 0 ? p.width * p.height : 0)
const longSide = (p) => (area(p) ? Math.max(p.width, p.height) : 0)
/** The long side of the largest photo (or map), 0 with no size known. */
export const longestSide = (items) => items.reduce((m, p) => Math.max(m, longSide(p)), 0)

export const isAlignmentStep = (step) => ALIGNMENT_STEPS.has(step)

/**
 * The pixels of the depth maps of all these photos at a detail's `scale`. A photo of unknown
 * size counts as the largest known one; null when no size is known. `longest`: the long side
 * of the project's largest photo, where these are a part of its photos.
 */
export function mapPixels(photos, scale, longest = longestSide(photos)) {
  if (!longestSide(photos)) return null
  const side = Math.sqrt(scale) * longest
  const largest = photos.reduce((a, b) => (area(b) > area(a) ? b : a))
  return photos.reduce((sum, p) => {
    const photo = area(p) ? p : largest
    return sum + area(photo) * Math.min(1, side / longSide(photo)) ** 2
  }, 0)
}

export function nearestDetail(scale) {
  const distance = (d) => Math.abs(Math.log(scale / DETAIL_SCALE[d]))
  return DETAILS.reduce((best, d) => (distance(d) < distance(best) ? d : best))
}

// The detail's scale of maps whose long side is `side`, of photos whose longest is `longest`.
const scaleOfSide = (side, longest) => Math.min(1, side / longest) ** 2

/** The scale the depth maps were made at, from their sizes; null without maps. */
export function depthMapScale(maps, photos) {
  const known = new Set(photos.filter((p) => area(p)).map((p) => p.uuid))
  const side = longestSide(maps.filter((m) => known.has(m.uuid)))
  if (!side) return null
  const scale = scaleOfSide(side, longestSide(photos))
  const exact = DETAIL_SCALE[nearestDetail(scale)]
  return Math.abs(scale / exact - 1) <= SNAP ? exact : scale
}

/** The scale a Depth Maps run asks for: its quality, or its working size when set. */
export function askedDepthScale({ quality = 'medium', maxDim = null } = {}, photos) {
  if (!(maxDim > 0)) return DETAIL_SCALE[quality] ?? DETAIL_SCALE.medium
  const longest = longestSide(photos)
  return longest ? scaleOfSide(maxDim, longest) : null
}

// Whether depth maps at `scale` are finer than the limits permit, whatever their number.
const isTooFine = (scale, { maxDetail }) => !!maxDetail && scale > DETAIL_SCALE[maxDetail] * (1 + SNAP)

/** The highest detail below `scale` whose depth maps stay within the limits, or null. */
export function fittingDetail(photos, limits, scale, longest = longestSide(photos)) {
  // Photos of no known size fit no detail that can be named.
  const within = (s) => (mapPixels(photos, s, longest) ?? Infinity) / 1e9 <= limits.maxGigapixels
  const fits = (s) => s < scale && !isTooFine(s, limits) && within(s)
  return DETAILS.findLast((d) => fits(DETAIL_SCALE[d])) ?? null
}

/**
 * @param {object} p
 * @param {string} p.step detect, match, sparse, depth, dense, dem, ortho, mesh or texture
 * @param {object | null} p.limits { maxGigapixels, maxDetail?, … }
 * @param {{ width?: number, height?: number }[]} p.photos those the limits count: for the
 *   alignment the ones it takes, later the ones it placed
 * @param {number} [p.longest] the long side of the largest photo of the whole project
 * @param {number | null} [p.scale] the depth maps' scale: the asked one for 'depth', that of
 *   the maps there are for the later steps; null when there is none to speak of
 * @returns null when the step fits, else
 *   { reason: 'size', gigapixels, maxGigapixels, detail, suggestedDetail: null }: photos too
 *   large to align, as not even the lowest detail's maps of them would fit, or
 *   { reason: 'gigapixels', gigapixels, maxGigapixels, detail, suggestedDetail } or
 *   { reason: 'detail', detail, maxDetail, suggestedDetail }: finer than was ever tried on
 *   such a computer, so refused also when the gigapixels fit
 */
export function capacityCheck({ step, limits, photos, longest = longestSide(photos), scale = null }) {
  if (!limits) return null
  const aligning = isAlignmentStep(step)
  const at = aligning ? DETAIL_SCALE.low : scale
  const pixels = at == null ? null : mapPixels(photos, at, longest)
  if (pixels == null) return null
  const w = pixels / 1e9
  const detail = nearestDetail(at)
  const suggestedDetail = aligning ? null : fittingDetail(photos, limits, at, longest)
  if (w > limits.maxGigapixels) {
    const reason = aligning ? 'size' : 'gigapixels'
    return { reason, gigapixels: w, maxGigapixels: limits.maxGigapixels, detail, suggestedDetail }
  }
  if (aligning || !isTooFine(at, limits)) return null
  return { reason: 'detail', detail, maxDetail: limits.maxDetail, suggestedDetail }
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
