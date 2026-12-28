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

/** The size of a photo's map when its long side is brought to `maxDim`; the square of
 *  `maxDim` for a photo of unknown size. */
function workingSize(im, maxDim) {
  if (!(im.width > 0 && im.height > 0)) return { width: maxDim, height: maxDim }
  const scale = Math.min(1, maxDim / Math.max(im.width, im.height))
  const { width, height } = widenedCanvas(im) ?? im
  return { width: Math.round(width * scale), height: Math.round(height * scale) }
}

/** The map of planDepthVram for a run over `images` with `settings`, as the worker gets them. */
export function depthVramMap(images, settings) {
  const { maxDim, maxSources } = depthMapSettings(settings)
  return {
    sizes: images.map((im) => workingSize(im, maxDim)),
    tileOverlap: DENSE_TUNING.depthTileOverlap,
    sources: maxSources,
    acmh: resolveViewSelection(settings.viewSelection, true) === 'acmh',
    prior: !!settings.planarPrior,
    geom: !!settings.geomPass,
  }
}
