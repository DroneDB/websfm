// What a run will write to project storage, roughly, and whether the space the browser
// reports free holds it (composables/useStorageForecast.js asks before the run). The
// forecasts lean high: a run that fits by a little is let through without a question,
// and one that does not is asked about before it starts rather than failing halfway.
import { STORAGE_FORECAST_TUNING } from './tuning.js'
import { KP_STRIDE } from './features/keypoints.js'

// Per keypoint: its row (Float32 × KP_STRIDE), a 128-byte descriptor and its colour.
const KEYPOINT_BYTES = KP_STRIDE * 4 + 128 + 3
// Per depth-map pixel: depth (2 bytes), cost (1), normals (3), colour (3)
// (core/dense/depthMapCodec.js planeBytes), and its preview PNG with what else the browser
// writes: complete runs grew the disk by 10 to 11.5 bytes a pixel, 13.5 at the most while
// they ran.
const DEPTH_PIXEL_BYTES = 2 + 1 + 3 + 3 + 2.5
// Per dense point: position, colour and normal in the cloud's octree (19 B), and the chunk
// files that stand beside it while it is built.
const DENSE_POINT_BYTES = 40
// Per raster cell: a DEM's heights, mask and support with its GeoTIFF and overviews; an
// orthophoto's RGBA GeoTIFF with overviews, before compression.
const RASTER_CELL_BYTES = { dem: 4 + 1 + 1 + 4 * 1.34, ortho: 4 * 1.34 }
// Per pixel of a photo as an orthophoto decodes it: the parts it reads, 3 bytes a pixel, in
// temporary files once they pass what memory holds (core/products/orthoMemory.js knows that
// only during the run). Complete runs of 50 to 1,000 photos wrote 0.5 to 1.65.
const ORTHO_PHOTO_PIXEL_BYTES = 1.75
// An orthophoto decodes a photo at up to this many of its pixels a cell (workers/ops/ortho.js).
const PHOTO_PX_PER_CELL = 2

const pixelsAt = ({ width = 0, height = 0 }, maxDim) => {
  const long = Math.max(width, height)
  if (!(long > 0)) return 0
  const f = maxDim > 0 && long > maxDim ? maxDim / long : 1
  return Math.round(width * f) * Math.round(height * f)
}

function orthoPhotoBytes({ photos = [], gsd, photoGsd }) {
  const scale = gsd > 0 && photoGsd > 0 ? Math.min(1, (PHOTO_PX_PER_CELL * photoGsd) / gsd) : 1
  return photos.reduce((n, p) => n + pixelsAt(p), 0) * scale * scale * ORTHO_PHOTO_PIXEL_BYTES
}

// A point is taken to be seen in this many maps, at the least: the forecast of a dense cloud
// leans high.
export const FORECAST_VIEWS = 2

/** The points a dense cloud of these maps ({ width, height, validPx? }) will have at most,
 *  each seen in `views` maps. */
export const forecastDensePoints = (maps = [], views = FORECAST_VIEWS) =>
  maps.reduce((n, m) => n + (m.validPx ?? (m.width || 0) * (m.height || 0)), 0) / Math.max(1, views || 1)

/**
 * Bytes `stage` will write:
 *   detect  { images, maxKeypoints }
 *   depth   { sizes: [{ width, height }] of the photos to map, maxDim }
 *   dense   { maps: [{ width, height, validPx? }], views } (views: maps that see a point)
 *   dem    { width, height } of the grid
 *   ortho  { width, height, gsd?, photoGsd?, photos? } of the grid; photos: [{ width, height }]
 *          it may read, at full size unless both cell sizes say that it needs less
 * → bytes, or 0 when the input says nothing.
 */
export function forecastRunBytes(stage, input = {}) {
  switch (stage) {
    case 'detect':
      return Math.max(0, input.images | 0) * Math.max(0, input.maxKeypoints || 0) * KEYPOINT_BYTES
    case 'depth':
      return (input.sizes ?? []).reduce((n, s) => n + pixelsAt(s, input.maxDim) * DEPTH_PIXEL_BYTES, 0)
    case 'dense':
      return Math.round(forecastDensePoints(input.maps, input.views ?? 1) * DENSE_POINT_BYTES)
    case 'dem':
    case 'ortho':
      return Math.round(
        Math.max(0, input.width || 0) * Math.max(0, input.height || 0) * RASTER_CELL_BYTES[stage] +
          orthoPhotoBytes(input),
      )
    default:
      return 0
  }
}

/**
 * Whether `needBytes` fits in the browser's storage as `estimate` ({ usage, quota },
 * navigator.storage.estimate()) reports it. → { short, needBytes (with the margin),
 * freeBytes }. In Chromium (`chromium`), `short` only when the free space is below what
 * Chromium reports regardless of the disk (reportedFreeCapGiB), so it is a real limit;
 * Firefox's and Safari's quota is the limit itself.
 */
export function storageShortfall(
  needBytes,
  estimate,
  {
    margin = STORAGE_FORECAST_TUNING.margin,
    chromium = true,
    capBytes = chromium ? STORAGE_FORECAST_TUNING.reportedFreeCapGiB * 1024 ** 3 : Infinity,
  } = {},
) {
  const need = Math.round(Math.max(0, needBytes || 0) * margin)
  if (!estimate || !Number.isFinite(estimate.quota)) return { short: false, needBytes: need, freeBytes: null }
  const free = Math.max(0, estimate.quota - (estimate.usage || 0))
  return { short: need > free && free < capBytes, needBytes: need, freeBytes: free }
}
