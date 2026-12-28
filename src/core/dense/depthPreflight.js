// What a pass of depth maps holds at its peak against the memory it may use, before it
// starts, and the working size of saved maps. The worker refuses a pass by it
// (workers/ops/dense.js) and the page asks it before it changes anything on disk
// (stores/reconstruction/depthRun.js), so the two never disagree. Pure.

import { fisheyeCanvas } from '../products/undistort.js'
import { hasDistortion } from '../sfm/distortion.js'
import { DENSE_TUNING } from '../tuning.js'
import { depthMapSettings, depthRasterMasked } from './depthMap.js'
import {
  DEFAULT_BUDGET_BYTES,
  depthMapsUnsavedFor,
  projectDensePeakBytes,
  streamedRetainedMaps,
  workingPixels,
} from './memBudget.js'

/** How a run's settings tile its maps: `tilePx` (0: each map in one piece), and `wasmPlanes`,
 *  its tiled planes in the worker's wasm memory (depthMap.js planDepthRun). */
export function depthTiling(settings) {
  const tilePx = Number.isInteger(settings.tilePx) && settings.tilePx > 0 ? settings.tilePx : 0
  const streamMaps = depthMapSettings(settings).streamMaps
  return { tilePx, wasmPlanes: settings.wasmPlanes === true && tilePx > 0 && streamMaps }
}

// The wider canvas of a fisheye (depthRasters.js undistortRaster), or null.
const canvasOf = (im) =>
  !im.fid && !hasDistortion(im.selfCal) ? fisheyeCanvas(im.K, im.dist, im.width, im.height) : null

/**
 * One pass: `nMaps` maps of the run's `images`, with `settings` as the worker gets them,
 * `uses` the rasters each map reads, in run order (depthOrder.js; null: all of them, held
 * throughout), `onGpu` the processor.
 * → { proj (memBudget.js projectDensePeakBytes), budget (what may be in buffers), ramBudget
 *     (all it may hold), over, need and available (of the limit it passes, else of the whole),
 *     workPixels (each image's), unsavedLimit (the finished maps that may wait unsaved) }
 */
export function depthPreflight({ images, uses, nMaps, settings, onGpu }) {
  const { maxDim, maxSources, geomConsistency, streamMaps } = depthMapSettings(settings)
  const { tilePx, wasmPlanes } = depthTiling(settings)
  const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
  // With wasm planes the whole run is held to the RAM limit and its buffers to `budget`.
  const ramBudget = wasmPlanes && settings.ramBudgetBytes > budget ? settings.ramBudgetBytes : budget
  // A fisheye's widened canvas at the photo's working scale, for every image (a source may be
  // outside this pass's share of the maps).
  const workPixels = images.map((im) => {
    const px = workingPixels(im.width, im.height, maxDim)
    const c = canvasOf(im)
    return c ? Math.round((px * (c.width * c.height)) / (im.width * im.height)) : px
  })
  // The finished maps that may wait unsaved on the page (a map's planes, 15 B/px).
  const unsavedLimit = depthMapsUnsavedFor(15 * Math.max(0, ...workPixels))
  const proj = projectDensePeakBytes({
    nImages: nMaps,
    maxDim,
    nSources: Math.min(16, maxSources),
    backend: onGpu ? 'gpu' : 'wasm',
    pixels: workPixels,
    grey: images.map((im) => !!im.grey),
    masked: images.map(depthRasterMasked),
    rasterUses: uses,
    retainedMaps: streamMaps ? streamedRetainedMaps(unsavedLimit) : nMaps,
    // The in-memory cross-view filter; streamed maps are filtered by a pass of its own.
    filterMaps: geomConsistency && !streamMaps ? nMaps : 0,
    planarPrior: !!settings.planarPrior,
    geomPass: !!settings.geomPass,
    geomCacheMaps: DENSE_TUNING.geomDepthCache,
    tilePx,
    tileOverlap: DENSE_TUNING.depthTileOverlap,
    wasmPlanes,
  })
  const overRam = proj.total > ramBudget
  const over = overRam || proj.pool > budget
  const [need, available] = over && !overRam ? [proj.pool, budget] : [proj.total, ramBudget]
  return { proj, budget, ramBudget, over, need, available, workPixels, unsavedLimit }
}

// The size of the depth map of `im` at a working size, as its raster is made
// (depthRasters.js): the photo's, never enlarged; a film scan's frame, always at that size;
// a fisheye's wider canvas.
function mapSize(im, maxDim) {
  const s = maxDim / Math.max(im.width, im.height)
  const scaled = (n) => Math.max(1, Math.round(n * (im.fid ? s : Math.min(1, s))))
  const width = scaled(im.width),
    height = scaled(im.height)
  const c = canvasOf(im)
  if (!c) return { width, height }
  return {
    width: Math.round((c.width * width) / im.width),
    height: Math.round((c.height * height) / im.height),
  }
}

/** The working size at which every one of the saved `maps` ({ uuid, width, height }) has the
 *  size it has, or null where there is none: maps of different runs. */
export function sizeOfMaps(images, maps) {
  const byUuid = new Map(images.map((im) => [im.uuid, im]))
  const known = maps.map((m) => ({ m, im: byUuid.get(m.uuid) })).filter(({ im }) => im?.width > 0 && im.height > 0)
  if (!known.length) return null
  // From the map reduced least; the others say whether it holds. A fisheye's canvas is
  // rounded, so its map gives the size to a pixel or two.
  const about = known.reduce((most, { m, im }) => {
    const { width, height } = canvasOf(im) ?? im
    return Math.max(most, (Math.max(im.width, im.height) * Math.max(m.width, m.height)) / Math.max(width, height))
  }, 0)
  const holds = (size) =>
    known.every(({ m, im }) => {
      const { width, height } = mapSize(im, size)
      return m.width === width && m.height === height
    })
  return [0, 1, -1, 2, -2].map((d) => Math.round(about) + d).find((size) => size > 0 && holds(size)) ?? null
}
