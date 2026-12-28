// The area a flight covers, read from the sparse model: the outline of the camera
// positions seen from above, widened by a margin, as a polygon Region (region.js); how
// much more ground the photos see than that area holds; and whether that area holds what
// the photos aim at. Pure.

import { convexHull } from '../ocr/quad.js'
import { cameraCenter } from '../sfm/geometry.js'
import { viewIndex } from '../dense/sparseInput.js'
import { basisFromUp } from './projection.js'
import { polygonHeights, flatRing, normalizeRegion, regionContains } from './region.js'
import { pointInPolygon } from './screenSelect.js'

// The margin, in half ground widths of a photo: at 1 the area reaches as far past the
// outer camera positions as a photo straight below one of them sees across its shorter
// side. On five aerial and object-capture sets this held 97–100 % of the sparse points;
// at 0.5 it held as few as 85 %.
export const OUTLINE_MARGIN = 1
// The photos see much more ground than the flight outline contains when the ground that
// sparse points cover is this many times the part of it inside the area. On the same
// five sets it is 1.00 to 1.13; at 1.5 the area leaves out a third of what was seen.
export const SUGGEST_AREA_RATIO = 1.5
// The share of the points near the photos' centres that the area must hold to be offered:
// an oblique flight aimed past its own outline sees much more than it too, and there the
// outline would cut away the subject. On the same five sets it is 99.8 to 100 %.
export const SUGGEST_AIMED_SHARE = 0.9

// Points of one photo that are enough for its distance to the ground.
const DEPTH_SAMPLES = 200
// A ground cell is covered when this many sparse points lie in it (one is a stray).
const CELL_POINTS = 3
// The sides of the polygon that rounds a corner of the margin.
const ARC_SIDES = 16

const median = (a) => a.sort((x, y) => x - y)[a.length >> 1]

// Half the ground width of a photo across its shorter side: the median over the photos of
// (distance to the points it sees) × (half that side) / (focal length). The principal
// point stands for half a side, which is all the precision a margin needs.
function halfPhotoWidth(cameras, points, index) {
  const widths = []
  for (const [uuid, cam] of cameras) {
    const seen = index.get(uuid)
    if (!seen?.length) continue
    const C = cameraCenter(cam)
    const step = Math.max(1, Math.floor(seen.length / DEPTH_SAMPLES))
    const depths = []
    for (let k = 0; k < seen.length; k += step) {
      const i = 3 * seen[k]
      depths.push(Math.hypot(points.pos[i] - C[0], points.pos[i + 1] - C[1], points.pos[i + 2] - C[2]))
    }
    widths.push((median(depths) * Math.min(cam.K.cx, cam.K.cy)) / cam.K.fx)
  }
  return widths.length ? median(widths) : 0
}

// The ground that sparse points cover, over the part of it inside the flat ring.
function seenRatio(points, up, ring, cell) {
  const { east, north } = basisFromUp(up)
  const cells = new Map()
  for (let i = 0; i < points.length; i++) {
    const x = points.pos[3 * i],
      y = points.pos[3 * i + 1],
      z = points.pos[3 * i + 2]
    const a = Math.floor((east[0] * x + east[1] * y + east[2] * z) / cell),
      b = Math.floor((north[0] * x + north[1] * y + north[2] * z) / cell)
    const key = `${a},${b}`
    const c = cells.get(key)
    if (c) c.n++
    else cells.set(key, { a, b, n: 1 })
  }
  let covered = 0,
    inside = 0
  for (const { a, b, n } of cells.values()) {
    if (n < CELL_POINTS) continue
    covered++
    if (pointInPolygon((a + 0.5) * cell, (b + 0.5) * cell, ring)) inside++
  }
  // Nothing seen inside: the flight does not look at what it flies over, and no ratio
  // says an outline of it is wanted.
  return inside ? covered / inside : null
}

// The share of the points near the photos' centres (in the middle half of the frame
// across and down) that lie inside `region`, over a sample of each photo's points; null
// where none lie there.
function aimedShare(cameras, points, index, region) {
  let aimed = 0,
    inside = 0
  for (const [uuid, { R, t, K }] of cameras) {
    const seen = index.get(uuid)
    if (!seen?.length) continue
    const step = Math.max(1, Math.floor(seen.length / DEPTH_SAMPLES))
    for (let k = 0; k < seen.length; k += step) {
      const i = 3 * seen[k]
      const x = points.pos[i],
        y = points.pos[i + 1],
        z = points.pos[i + 2]
      const c = [0, 1, 2].map((r) => R[r][0] * x + R[r][1] * y + R[r][2] * z + t[r])
      // The principal point stands for half a side, as in halfPhotoWidth.
      if (!(c[2] > 0) || Math.abs((K.fx * c[0]) / c[2]) > K.cx / 2 || Math.abs((K.fy * c[1]) / c[2]) > K.cy / 2)
        continue
      aimed++
      if (regionContains(region, x, y, z)) inside++
    }
  }
  return aimed ? inside / aimed : null
}

/**
 * The flight's area: { polygon: { up, ring, heights }, seenRatio, aimed } or null (fewer than
 * two posed photos, or no points). `cameras`: Map uuid → { R, t, K }; `points`: the
 * sparse points ({ length, pos, vstart, vcam, viewUuids }); `up`: the vertical in the
 * model's frame. `margin` in half ground widths of a photo (OUTLINE_MARGIN).
 */
export function flightArea({ cameras, points, up, margin = OUTLINE_MARGIN }) {
  if (!up || !(cameras?.size >= 2) || !points?.length) return null
  // uuid → the points a photo sees, read once for both measures.
  const index = viewIndex({ n: points.length, vstart: points.vstart, vcam: points.vcam, viewUuids: points.viewUuids })
  const half = halfPhotoWidth(cameras, points, index)
  if (!(half > 0)) return null
  const { east, north, up: unitUp } = basisFromUp(up)
  const centres = [...cameras.values()].map((cam) => {
    const C = cameraCenter(cam)
    return [east[0] * C[0] + east[1] * C[1] + east[2] * C[2], north[0] * C[0] + north[1] * C[1] + north[2] * C[2]]
  })
  // The hull of the positions, each widened to a circle of the margin around it.
  const reach = (margin * half) / Math.cos(Math.PI / ARC_SIDES)
  const outline = convexHull(
    convexHull(centres).flatMap(([a, b]) =>
      Array.from({ length: ARC_SIDES }, (_, k) => [
        a + reach * Math.cos((2 * Math.PI * k) / ARC_SIDES),
        b + reach * Math.sin((2 * Math.PI * k) / ARC_SIDES),
      ]),
    ),
  )
  if (outline.length < 3) return null
  const ring = outline.map(([a, b]) => [0, 1, 2].map((k) => a * east[k] + b * north[k]))
  const heights = polygonHeights(points.pos.subarray(0, 3 * points.length), { up: unitUp, ring })
  const polygon = { up: unitUp, ring, heights }
  return {
    polygon,
    seenRatio: seenRatio(points, unitUp, flatRing(polygon), half / 4),
    aimed: aimedShare(cameras, points, index, normalizeRegion({ polygon })),
  }
}

/** Whether to offer the area: the photos see much more than it holds, and aim into it. */
export const suggestsArea = (area) =>
  !!area && area.seenRatio >= SUGGEST_AREA_RATIO && area.aimed >= SUGGEST_AIMED_SHARE
