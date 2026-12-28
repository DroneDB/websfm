// Which photos of a depth run get a map when the project has a Region (core/products/
// region.js): those that can see it. Every photo stays a source view of the others, so a
// neighbour of a photo that sees the region is matched against it all the same; only its
// own map is not made. Pure.
//
// "Can see" errs on the side of seeing. A photo sees the region when its frame, widened by
// VIEW_MARGIN, holds any part of the region's volume: the faces of the
// box or prism are clipped against the four sides of the view. Occlusion is not asked. A
// photo that fails this has no pixel whose point can lie in the region, so it adds nothing
// to a cloud cut to the region and no view of it can confirm or reject a point there.

import { regionFaces, regionCopy } from '../products/region.js'
import { journalKey } from '../runJournal.js'
import { fisheyeCanvas } from '../products/undistort.js'
import { hasDistortion } from '../sfm/distortion.js'

// How far a frame is widened on each side, in shares of its longer side: room for the
// shift that a rolling-shutter or refraction correction leaves against the camera's pose.
const VIEW_MARGIN = 0.02

// The part of a polygon (camera coordinates) on the inner side n·p ≥ 0 of a plane
// through the camera centre (Sutherland–Hodgman). Empty when none of it is.
function clip(polygon, [a, b, c]) {
  const out = []
  for (let i = 0; i < polygon.length; i++) {
    const p = polygon[i],
      q = polygon[(i + 1) % polygon.length]
    const dp = a * p[0] + b * p[1] + c * p[2],
      dq = a * q[0] + b * q[1] + c * q[2]
    if (dp >= 0) out.push(p)
    if (dp >= 0 !== dq >= 0) {
      const s = dp / (dp - dq)
      out.push([p[0] + s * (q[0] - p[0]), p[1] + s * (q[1] - p[1]), p[2] + s * (q[2] - p[2])])
    }
  }
  return out
}

// The four sides of an image's view as inner normals in camera coordinates, over the grid
// its depth map is made on: the photo's own pinhole frame, or the wider canvas of a
// fisheye (workers/ops/dense.js), widened by `margin` × the longer side. null for a
// photo whose size is not known.
function viewSides({ K, width, height, dist, selfCal, fid }, margin) {
  if (!(width > 0 && height > 0)) return null
  const canvas = !fid && !hasDistortion(selfCal) ? fisheyeCanvas(K, dist, width, height) : null
  const left = canvas ? -canvas.dx : 0,
    top = canvas ? -canvas.dy : 0
  const right = left + (canvas?.width ?? width),
    bottom = top + (canvas?.height ?? height)
  const m = margin * Math.max(right - left, bottom - top)
  return [
    [K.fx, 0, K.cx - (left - m)],
    [-K.fx, 0, right + m - K.cx],
    [0, K.fy, K.cy - (top - m)],
    [0, -K.fy, bottom + m - K.cy],
  ]
}

/**
 * The indices of the images that see the region. `images`: [{ R, t, K, width, height,
 * dist?, selfCal?, fid? }], a depth run's (stores/reconstruction/depthRun.js). An image of
 * unknown size counts as seeing it.
 */
export function photosSeeingRegion(images, region, { margin = VIEW_MARGIN } = {}) {
  const faces = regionFaces(region)
  const seeing = []
  images.forEach((im, i) => {
    const sides = viewSides(im, margin)
    const { R, t } = im
    const toCamera = ([x, y, z]) => [
      R[0][0] * x + R[0][1] * y + R[0][2] * z + t[0],
      R[1][0] * x + R[1][1] * y + R[1][2] * z + t[1],
      R[2][0] * x + R[2][1] * y + R[2][2] * z + t[2],
    ]
    const sees = !sides || faces.some((face) => sides.reduce(clip, face.map(toCamera)).length > 0)
    if (sees) seeing.push(i)
  })
  return seeing
}

/**
 * The maps a depth run has still to make, as indices into `images`: of those that see the
 * region (`seeing`; null: every image), the ones that are not saved yet (`saved`: uuids).
 * null when that is every image.
 */
export function mapsToMake(images, seeing, saved) {
  if (!seeing && !saved.size) return null
  return (seeing ?? images.map((_, i) => i)).filter((i) => !saved.has(images[i].uuid))
}

/** What a run journal and the depth summary know a region by; null for no region. */
export const regionKey = (region) => (region ? journalKey(regionCopy(region)) : null)

/**
 * How many photos have no depth map because the maps were made for another Region than
 * the one that applies now (`region`, or null): `made` is the depth summary's record,
 * { key, skipped } (null or absent: every photo has one).
 */
export const photosWithoutMaps = (made, region) => (made && made.key !== regionKey(region) ? made.skipped : 0)
