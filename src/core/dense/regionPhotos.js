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

import { regionFaces, regionContains, regionDepthShape } from '../products/region.js'
import { journalKey } from '../runJournal.js'
import { fisheyeCanvas } from '../products/undistort.js'
import { hasDistortion } from '../sfm/distortion.js'
import { cameraCenter } from '../sfm/geometry.js'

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

// The depths, along the camera's axis, over which a view holds part of the region's volume:
// [near, far], or null when it holds none. The ends of the part inside a view lie on the
// clipped faces, and at the camera where that stands inside the volume.
function depthsInView(region, faces, { R, t }, sides) {
  const toCamera = ([x, y, z]) => [
    R[0][0] * x + R[0][1] * y + R[0][2] * z + t[0],
    R[1][0] * x + R[1][1] * y + R[1][2] * z + t[1],
    R[2][0] * x + R[2][1] * y + R[2][2] * z + t[2],
  ]
  let near = Infinity,
    far = -Infinity
  for (const face of faces)
    for (const p of sides.reduce(clip, face.map(toCamera))) {
      if (p[2] < near) near = p[2]
      if (p[2] > far) far = p[2]
    }
  if (!(far >= near)) return null
  const C = cameraCenter({ R, t })
  return [regionContains(region, ...C) ? 0 : near, far]
}

/** The positions (flat xyz) inside a region. */
export function positionsInRegion(pos, region) {
  const out = new Float64Array(pos.length)
  let n = 0
  for (let i = 0; i < pos.length; i += 3) {
    if (!regionContains(region, pos[i], pos[i + 1], pos[i + 2])) continue
    out.set([pos[i], pos[i + 1], pos[i + 2]], n)
    n += 3
  }
  return out.subarray(0, n)
}

/**
 * The depth search of one map with a Region. `range` [min, max] is the photo's own, from
 * all its sparse points, and `inside` what its points inside the region give
 * (depthMap.js depthRangeOf; null: too few for a range). Where those points pass the own
 * range, unpadded, it is widened on that side to their padded range: a few points in front
 * of much else lie outside the own percentiles. The result is cut to the depths at which
 * the view (`cam` { R, t }, intrinsics `K` of the `width` × `height` raster) holds the
 * region; where the two do not meet, those depths are searched in its place, as the own
 * range holds no point of the region. A photo that only grazes the region is then searched
 * over the few depths of that part, and its pixels of anything else, which the region
 * leaves out, find no true depth. A range that the points inside do not pass and that lies
 * inside the region's depths stays as it was, so its map is the one made without a region.
 */
export function regionDepthRange(region, cam, K, width, height, range, inside = null) {
  const both = [
    inside && inside.core[0] < range[0] ? Math.min(range[0], inside.depthMin) : range[0],
    inside && inside.core[1] > range[1] ? Math.max(range[1], inside.depthMax) : range[1],
  ]
  const held = depthsInView(region, regionFaces(region), cam, viewSides({ K, width, height }, VIEW_MARGIN))
  if (!held) return both
  const near = Math.max(both[0], held[0]),
    far = Math.min(both[1], held[1])
  return far > near ? [near, far] : held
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
    if (!sides || depthsInView(region, faces, im, sides)) seeing.push(i)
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

/** What a run journal knows a region by; null for no region. */
export const regionKey = (region) => (region ? journalKey(regionDepthShape(region)) : null)

/**
 * How many of `images` see the region that applies now (`region`; null: all of them) and
 * have no depth map because the maps were made for a region that they do not see (`made`;
 * null: for none, so that no photo was left out). A photo that sees both was tried by that
 * run: a map that it lacks has another cause.
 */
export function photosLeftOut(images, made, region) {
  if (!made) return 0
  const tried = new Set(photosSeeingRegion(images, made))
  const seeing = region ? photosSeeingRegion(images, region) : images.map((_, i) => i)
  return seeing.filter((i) => !tried.has(i)).length
}
