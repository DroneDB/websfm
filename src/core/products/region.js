// The reconstruction REGION (Tools ▸ Model ▾ ▸ Region): the part of the sparse model's
// frame that bounds the dense stages, an axis-aligned box or a polygon seen from above.
// Pure, no Vue/Pinia/OPFS/DOM.
//
// What it does, per consumer:
//   - depth maps: a photo that cannot see it gets no depth map, and the depth search of
//     the others is cut to the depths at which their view holds it, so PatchMatch does
//     not search the far background (core/dense/regionPhotos.js);
//   - fusion: a fused point outside it is never accumulated;
//   - mesh / DEM: their input points are clipped to it.
// It never moves or deletes anything already computed — it shapes what the next
// run produces.
//
// A region is model-frame data, so it is a CACHE of the model it was drawn on and
// carries that model's stamp `{ id, createdAt }` exactly like the scale fit: a new
// reconstruction (same id, new createdAt) makes it stale, and a stale region is
// IGNORED, never silently applied to a different frame.
//
import { basisFromUp } from './projection.js'
import { bandedPolygonTest } from './screenSelect.js'

// Shape: { min: [x,y,z], max: [x,y,z], sourceStamp: { id, createdAt } } — a box — and
// for a polygon also `polygon: { up: [x,y,z], ring: [[x,y,z], …], heights: [lo, hi] }`:
// the prism over the ring's outline seen along the unit vector `up`, between the two
// heights (values of point · up). The ring's own heights do not count. min and max are
// then the prism's bounds, so whatever reads only the box takes a superset.

const dot = (a, x, y, z) => a[0] * x + a[1] * y + a[2] * z

// The polygon as usable numbers, or null: a unit up, three or more vertices that
// enclose an area, and heights that enclose a span.
function normalizePolygon(p) {
  if (!p || !Array.isArray(p.up) || !Array.isArray(p.ring) || !Array.isArray(p.heights)) return null
  const up = p.up.map(Number)
  const len = Math.hypot(...up)
  if (up.length !== 3 || !(len > 0) || !Number.isFinite(len)) return null
  const ring = p.ring.map((v) => [Number(v?.[0]), Number(v?.[1]), Number(v?.[2])])
  const heights = [Number(p.heights[0]), Number(p.heights[1])]
  if (ring.length < 3 || !ring.every((v) => v.every(Number.isFinite))) return null
  if (!heights.every(Number.isFinite) || !(heights[1] > heights[0])) return null
  // A normal that is already of unit length is left as it is, so that a saved polygon
  // reads back bit for bit.
  const unit = Math.abs(len - 1) < 1e-12 ? up : up.map((v) => v / len)
  const flat = flatRing({ up: unit, ring })
  let area = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++)
    area += flat[2 * j] * flat[2 * i + 1] - flat[2 * i] * flat[2 * j + 1]
  return Math.abs(area) > 0 ? { up: unit, ring, heights } : null
}

/** The ring of a polygon in its plane, as the flat [a0,b0,a1,b1,…] the 2D tests take. */
export function flatRing({ up, ring }) {
  const { east, north } = basisFromUp(up)
  const out = new Float64Array(2 * ring.length)
  ring.forEach(([x, y, z], i) => {
    out[2 * i] = dot(east, x, y, z)
    out[2 * i + 1] = dot(north, x, y, z)
  })
  return out
}

/** The point at `height` along up over (or under) a point of the ring. */
export function atHeight(up, [x, y, z], height) {
  const d = height - dot(up, x, y, z)
  return [x + d * up[0], y + d * up[1], z + d * up[2]]
}

// The bounds of a prism, widened by a rounding's worth so that a point on a face of the
// prism is never outside them.
function prismBounds(polygon) {
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity]
  for (const v of polygon.ring)
    for (const h of polygon.heights) {
      const p = atHeight(polygon.up, v, h)
      for (let a = 0; a < 3; a++) {
        if (p[a] < min[a]) min[a] = p[a]
        if (p[a] > max[a]) max[a] = p[a]
      }
    }
  const pad = 1e-9 * Math.max(...[0, 1, 2].map((a) => max[a] - min[a]))
  return { min: min.map((v) => v - pad), max: max.map((v) => v + pad) }
}

/** A usable region (a box with min < max on every axis, or a polygon), or null. */
export function normalizeRegion(r) {
  if (!r) return null
  const stamp = r.sourceStamp ? { sourceStamp: { ...r.sourceStamp } } : {}
  if (r.polygon) {
    const polygon = normalizePolygon(r.polygon)
    return polygon ? { ...prismBounds(polygon), polygon, ...stamp } : null
  }
  if (!Array.isArray(r.min) || !Array.isArray(r.max)) return null
  const min = r.min.map(Number),
    max = r.max.map(Number)
  for (let a = 0; a < 3; a++) {
    if (!Number.isFinite(min[a]) || !Number.isFinite(max[a]) || !(max[a] > min[a])) return null
  }
  return { min, max, ...stamp }
}

/**
 * A plain copy of a region's geometry, without its stamp: what a run takes (Vue proxies
 * cannot be posted to a worker) and what a key or a journal compares.
 */
export function regionCopy(r) {
  const p = r.polygon
  return {
    min: [...r.min],
    max: [...r.max],
    ...(p ? { polygon: { up: [...p.up], ring: p.ring.map((v) => [...v]), heights: [...p.heights] } } : {}),
  }
}

// The rule of the depth search with a Region (core/dense/regionPhotos.js). Raised when the
// rule changes, so that maps made by an older one are neither kept nor continued.
const DEPTH_RULE = 4

/** What the keys of depth maps made with a region hold of it: its geometry and the rule. */
export const regionDepthShape = (r) => ({ ...regionCopy(r), depthRule: DEPTH_RULE })

/**
 * A polygon drawn on the map, in the model's frame: `ring` [[x,y], …] in the CRS of
 * `frame` (a georeference, georef.js frameFromSimilarity), laid at the median height of
 * the sparse points (`positions`, flat model xyz; a sample is read) and taken back into
 * the model. A closing vertex that repeats the first is left out.
 */
export function ringInModel(ring, frame, positions) {
  const n = Math.floor(positions.length / 3)
  const step = Math.max(1, Math.floor(n / 2000))
  const heights = []
  for (let i = 0; i < n; i += step)
    heights.push(frame.fromSfm([positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]])[2])
  heights.sort((a, b) => a - b)
  const h = heights[heights.length >> 1] ?? 0
  const [first, last] = [ring[0], ring[ring.length - 1]]
  const open = ring.length > 1 && first[0] === last[0] && first[1] === last[1] ? ring.slice(0, -1) : ring
  return open.map(([x, y]) => frame.toSfm([x, y, h]))
}

/** The region's surface as planar polygons of 3D points: a box's six faces, a prism's
 * floor, roof and walls. */
export function regionFaces(r) {
  if (r.polygon) {
    const { up, ring, heights } = r.polygon
    const [floor, roof] = heights.map((h) => ring.map((v) => atHeight(up, v, h)))
    const walls = ring.map((_, i) => {
      const j = (i + 1) % ring.length
      return [floor[i], floor[j], roof[j], roof[i]]
    })
    return [floor, roof, ...walls]
  }
  const { min, max } = r
  const faces = []
  for (let a = 0; a < 3; a++) {
    const b = (a + 1) % 3,
      c = (a + 2) % 3
    for (const side of [min[a], max[a]]) {
      faces.push(
        [
          [min[b], min[c]],
          [max[b], min[c]],
          [max[b], max[c]],
          [min[b], max[c]],
        ].map(([u, v]) => {
          const p = [0, 0, 0]
          p[a] = side
          p[b] = u
          p[c] = v
          return p
        }),
      )
    }
  }
  return faces
}

/**
 * Is `region` usable against `model` (the main sparse cloud)?
 * @returns {{ active: boolean, reason: 'none'|'invalid'|'no-model'|'stale'|null }}
 */
export function regionStatus(region, model) {
  if (!region) return { active: false, reason: 'none' }
  if (!normalizeRegion(region)) return { active: false, reason: 'invalid' }
  if (!model) return { active: false, reason: 'no-model' }
  const s = region.sourceStamp
  if (!s || s.id !== model.id || s.createdAt !== (model.createdAt ?? null)) return { active: false, reason: 'stale' }
  return { active: true, reason: null }
}

// A polygon's test, compiled once per polygon object (a region is replaced, never edited
// in place): the fusion asks it once per depth pixel.
const prisms = new WeakMap()
function prismTest(polygon) {
  let test = prisms.get(polygon)
  if (!test) {
    const { up, heights } = polygon
    const { east, north } = basisFromUp(up)
    const inOutline = bandedPolygonTest(flatRing(polygon))
    test = (x, y, z) => {
      const h = dot(up, x, y, z)
      return h >= heights[0] && h <= heights[1] && inOutline(dot(east, x, y, z), dot(north, x, y, z))
    }
    prisms.set(polygon, test)
  }
  return test
}

export function regionContains(r, x, y, z) {
  if (!(x >= r.min[0] && x <= r.max[0] && y >= r.min[1] && y <= r.max[1] && z >= r.min[2] && z <= r.max[2]))
    return false
  return !r.polygon || prismTest(r.polygon)(x, y, z)
}

/**
 * Keep-mask of a flat position buffer against the region.
 * @returns {{ keep: Uint8Array, kept: number }}
 */
export function regionMask(pos, count, r) {
  const keep = new Uint8Array(count)
  let kept = 0
  for (let i = 0; i < count; i++) {
    if (regionContains(r, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])) {
      keep[i] = 1
      kept++
    }
  }
  return { keep, kept }
}

/**
 * A robust box around a set of positions: the per-axis [q, 1−q] quantiles, each side
 * then carried on over the points beyond it as long as they follow on without a gap
 * wider than `gap` × the quantile extent, and grown by `margin` × the extent. A handful
 * of stray sparse points (each behind a gap) does not set the region, the way a plain
 * min/max would; a tower or a tree line above the 98th percentile of heights (points
 * all the way up) is not cut.
 * `positions` is a flat [x,y,z,…] array or typed array.
 */
export function regionFromPositions(
  positions,
  { quantile = 0.02, margin = 0.05, gap = 0.02, maxSamples = 200_000 } = {},
) {
  const n = Math.floor(positions.length / 3)
  if (n < 2) return null
  const stride = Math.max(1, Math.floor(n / maxSamples))
  const m = Math.ceil(n / stride)
  const axes = [new Float64Array(m), new Float64Array(m), new Float64Array(m)]
  let k = 0
  for (let i = 0; i < n && k < m; i += stride, k++) {
    axes[0][k] = positions[i * 3]
    axes[1][k] = positions[i * 3 + 1]
    axes[2][k] = positions[i * 3 + 2]
  }
  const min = [],
    max = []
  for (const a of axes) {
    const [lo, hi] = robustRange(a.subarray(0, k), { quantile, gap })
    const grow = Math.max((hi - lo) * margin, 1e-9)
    min.push(lo - grow)
    max.push(hi + grow)
  }
  return { min, max }
}

// The [quantile, 1−quantile] range of `v` (sorted in place), each end carried over the
// values beyond it that follow on without a gap wider than `gap` × that range.
function robustRange(v, { quantile, gap }) {
  const k = v.length
  v.sort()
  let i0 = Math.min(k - 1, Math.max(0, Math.round(quantile * (k - 1)))),
    i1 = Math.min(k - 1, Math.max(0, Math.round((1 - quantile) * (k - 1))))
  const step = Math.max((v[i1] - v[i0]) * gap, 1e-12)
  while (i1 + 1 < k && v[i1 + 1] - v[i1] <= step) i1++
  while (i0 > 0 && v[i0] - v[i0 - 1] <= step) i0--
  return [v[i0], v[i1]]
}

/**
 * The heights of a polygon region, from the sparse points that lie inside its outline
 * (all of them when fewer than two do): their robust range, widened on each side by
 * `margin` × that range and at least by `floor` × the outline's diagonal, so a roof or a
 * ditch that the sparse model has no point on stays inside. null without points.
 * `positions`: flat [x,y,z,…]; `polygon`: { up, ring }.
 */
export function polygonHeights(positions, polygon, { quantile = 0.02, gap = 0.02, margin = 0.25, floor = 0.05 } = {}) {
  const n = Math.floor(positions.length / 3)
  if (!n) return null
  const up = polygon.up
  const { east, north } = basisFromUp(up)
  const flat = flatRing(polygon)
  const inOutline = bandedPolygonTest(flat)
  const inside = new Float64Array(n),
    all = new Float64Array(n)
  let k = 0
  for (let i = 0; i < n; i++) {
    const x = positions[3 * i],
      y = positions[3 * i + 1],
      z = positions[3 * i + 2]
    all[i] = dot(up, x, y, z)
    if (inOutline(dot(east, x, y, z), dot(north, x, y, z))) inside[k++] = all[i]
  }
  const [lo, hi] = robustRange(k >= 2 ? inside.subarray(0, k) : all, { quantile, gap })
  const span = (a) => {
    let min = Infinity,
      max = -Infinity
    for (let i = a; i < flat.length; i += 2) {
      if (flat[i] < min) min = flat[i]
      if (flat[i] > max) max = flat[i]
    }
    return max - min
  }
  const grow = Math.max((hi - lo) * margin, Math.hypot(span(0), span(1)) * floor, 1e-9)
  return [lo - grow, hi + grow]
}
