// What a depth run asks of the GPU memory plan (core/vramPlan.js planDepthVram): the sizes
// of its maps and the passes that shape a kernel call, the same for the page, which plans
// before the start, and the worker, which plans again after a lost device. Pure.

import { DENSE_TUNING } from '../tuning.js'
import { fisheyeCanvas } from '../products/undistort.js'
import { hasDistortion } from '../sfm/distortion.js'
import { depthMapSettings, resolveViewSelection } from './depthMap.js'

/** The canvas a fisheye photo is widened to (undistortRaster), in the photo's own pixels;
 *  null for a photo that keeps its frame. */
export const widenedCanvas = (im) =>
  !im.fid && !hasDistortion(im.selfCal) ? fisheyeCanvas(im.K, im.dist, im.width, im.height) : null

/** The size of a photo's depth map at a working size, as its raster is made
 *  (workers/ops/depthRasters.js): the photo's, never enlarged; a film scan's frame, always at
 *  that size; a fisheye's wider canvas. The square of `maxDim` for a photo of unknown size. */
export function depthMapSize(im, maxDim) {
  if (!(im.width > 0 && im.height > 0)) return { width: maxDim, height: maxDim }
  const s = maxDim / Math.max(im.width, im.height)
  const scaled = (n) => Math.max(1, Math.round(n * (im.fid ? s : Math.min(1, s))))
  const width = scaled(im.width),
    height = scaled(im.height)
  const c = widenedCanvas(im)
  if (!c) return { width, height }
  return {
    width: Math.round((c.width * width) / im.width),
    height: Math.round((c.height * height) / im.height),
  }
}

/** The map of planDepthVram for a run over `images` with `settings`, as the worker gets them. */
export function depthVramMap(images, settings) {
  const { maxDim, maxSources } = depthMapSettings(settings)
  return {
    sizes: images.map((im) => depthMapSize(im, maxDim)),
    tileOverlap: DENSE_TUNING.depthTileOverlap,
    sources: maxSources,
    acmh: resolveViewSelection(settings.viewSelection, true) === 'acmh',
    prior: !!settings.planarPrior,
    geom: !!settings.geomPass,
  }
}
