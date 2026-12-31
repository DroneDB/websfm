// A large surface with no texture in the photos, above all a white roof clipped by the
// exposure, has no depth: every matching window on it is flat, so no view can measure it.
// Where the depths around such a region lie on one plane, the region gets that plane. The idea
// of fitting planes to the textureless regions of a view is that of Romanoni and Matteucci,
// "TAPA-MVS: Textureless-Aware PatchMatch Multi-View Stereo" (2019).
//
// A plane is found in one map from its own measured depths (findFlatFills) and then judged
// against the measured depths of the other maps (geomFilter.js judgeFilledDepths): a filled
// pixel is never evidence for another. Both are pure and depend on the measured maps alone, so
// running the fill again gives the same maps, whatever their order or the number of workers.

import { DENSE_TUNING } from '../tuning.js'
import { DEPTHMAP_DEFAULTS } from '../defaults.user.js'
import { boolOpt } from './denseOptions.js'
import { FILLED_COST } from './depthMapCodec.js'
import { filterSettings, judgeFilledDepths } from './geomFilter.js'
import { sliceMisses, unprojectPixel } from './denseGeometry.js'
import { isOct, encodeOctNormals } from './octNormals.js'
import { localArray } from '../bigArray.js'
import { pluralize } from '../textFormat.js'

// The radius of the window that says whether a pixel is flat: the matching window's (7×7).
const RADIUS = 3
const WINDOW = (2 * RADIUS + 1) ** 2
// Plane hypotheses tried per region, and the depths each is scored on.
const TRIES = 300
const SCORED = 500
// The fewest depths around a region that can carry a plane.
const MIN_RIM = 50
// A filled depth further than this from the median depth around its region (a share of it) is
// a plane seen almost edge-on, not a surface.
const REACH = 0.3

/** Whether the run's switch fills flat regions (Fill clipped surfaces). Left to itself it
 *  does, except in an object capture, whose flat regions are often the backdrop around the
 *  object: planes fitted there floated in space the other photos saw into. */
export const flatFillOn = (settings = {}) =>
  boolOpt(settings.flatFill ?? DEPTHMAP_DEFAULTS.flatFill, settings.sceneType !== 'object')

/** Whether a run's saved maps get the fill: it is judged against the other maps, so it goes
 *  with the cross-view filter. */
export const fillApplies = (settings = {}) => flatFillOn(settings) && settings.geomConsistency !== false

// Bytes finding the fill of one map holds: its planes as read (depth 4, colours 3, cost 4)
// and the search (grey 1, state 1, queue 4, rim marks 4).
export const flatFillBytes = (pixels) => 21 * pixels

// Bytes judging the fill of one map holds beside the measured planes kept for later: its
// filled depths (4), costs, verdicts, witnesses and agreements (4), the counts of a view at a
// time (4), one other map's measured and filled planes (8) and the counts of its fill (5).
export const fillJudgeBytes = (pixels) => 25 * pixels

/**
 * How the fill over saved maps fits the memory. `n` maps, `pixels` those of the largest,
 * `views` the maps one may be judged against, `fillBytes` what the found fills take once (0
 * before they are found). A worker holds the planes of the map it finds or judges and, unless
 * one worker could not hold those of all its views, measured planes of others for the next map;
 * the page holds the fills, and each worker a copy of its share.
 * → { workers, cacheBytes (per worker), bytes (of the run) }, or null where one worker does
 * not fit `budget`.
 */
export function fillPlan({ n, pixels, views, budget, poolSize, fillBytes = 0, mapsPerWorker = 16 }) {
  const fixed = Math.max(flatFillBytes(pixels), fillJudgeBytes(pixels))
  const all = Math.max(0, views) * 4 * pixels
  const wanted = fixed + all <= budget ? all : 0
  for (let workers = Math.max(1, Math.min(poolSize, Math.floor(n / mapsPerWorker))); workers >= 1; workers--) {
    const data = (1 + workers) * fillBytes
    const each = (budget - data) / workers
    if (each < fixed) continue
    const cacheBytes = Math.floor(Math.min(wanted, each - fixed))
    return { workers, cacheBytes, bytes: workers * (fixed + cacheBytes) + data }
  }
  return null
}

// The grey of a colour plane, and the pixels without a depth whose window is bright and has a
// grey spread under `maxSd`, from running column sums: integers, so the same on every run.
function flatPixels(depth, rgb, w, h, { maxSd, minGrey }, excluded) {
  const n = w * h
  const grey = localArray(Uint8Array, n)
  for (let i = 0; i < n; i++) grey[i] = (77 * rgb[3 * i] + 150 * rgb[3 * i + 1] + 29 * rgb[3 * i + 2] + 128) >> 8
  const state = localArray(Uint8Array, n)
  const limit = (maxSd * WINDOW) ** 2
  const sum = new Int32Array(w),
    squares = new Int32Array(w)
  const addRow = (y, sign) => {
    for (let x = 0, i = y * w; x < w; x++, i++) {
      sum[x] += sign * grey[i]
      squares[x] += sign * grey[i] * grey[i]
    }
  }
  const size = 2 * RADIUS + 1
  if (w < size || h < size) return { grey, state }
  for (let y = 0; y < size; y++) addRow(y, 1)
  for (let y = RADIUS; y < h - RADIUS; y++) {
    let s = 0,
      s2 = 0
    for (let x = 0; x < size; x++) {
      s += sum[x]
      s2 += squares[x]
    }
    for (let x = RADIUS; x < w - RADIUS; x++) {
      const i = y * w + x
      if (!(depth[i] > 0) && !excluded?.[i] && s >= minGrey * WINDOW && WINDOW * s2 - s * s <= limit) state[i] = 1
      if (x + RADIUS + 1 < w) {
        s += sum[x + RADIUS + 1] - sum[x - RADIUS]
        s2 += squares[x + RADIUS + 1] - squares[x - RADIUS]
      }
    }
    if (y + RADIUS + 1 < h) {
      addRow(y + RADIUS + 1, 1)
      addRow(y - RADIUS, -1)
    }
  }
  return { grey, state }
}

// The longest connected stretch (pixels within 2 px of each other) of the edge pixels in
// `off`.
function longestStretch(off, w) {
  const left = new Set(off)
  let longest = 0
  for (const start of off) {
    if (!left.delete(start)) continue
    const group = [start]
    for (let n = 0; n < group.length; n++)
      for (let dv = -2; dv <= 2; dv++)
        for (let du = -2; du <= 2; du++) {
          const j = group[n] + dv * w + du
          if (left.delete(j)) group.push(j)
        }
    longest = Math.max(longest, group.length)
  }
  return longest
}

// The edge pixels beside which another surface stands: a depth lies within `reach`, and none
// of the nearest ones is on the plane (a, b, c) of the region.
function offPlane(edge, { depth, w, h, K }, [a, b, c], reach, tol) {
  const out = []
  for (const i of edge) {
    const x = i % w,
      y = (i - x) / w
    let nearest = Infinity,
      on = false
    for (let v = Math.max(0, y - reach); v <= Math.min(h - 1, y + reach); v++)
      for (let u = Math.max(0, x - reach); u <= Math.min(w - 1, x + reach); u++) {
        const k = v * w + u
        const distance = (u - x) ** 2 + (v - y) ** 2
        if (!(depth[k] > 0) || distance > nearest) continue
        const z = 1 / ((a * (u - K.cx)) / K.fx + (b * (v - K.cy)) / K.fy + c)
        const agrees = Math.abs(depth[k] - z) <= tol * z
        on = distance < nearest ? agrees : on || agrees
        nearest = distance
      }
    if (nearest < Infinity && !on) out.push(i)
  }
  return out
}

// The solution of the 3×3 system m·x = v (m row-major), or null where it has none.
function solve3(m, v) {
  const [a, b, c, d, e, f, g, h, i] = m
  const A = e * i - f * h,
    B = f * g - d * i,
    C = d * h - e * g
  const det = a * A + b * B + c * C
  if (!(Math.abs(det) > 1e-12 * (Math.abs(a * A) + Math.abs(b * B) + Math.abs(c * C)))) return null
  return [
    (v[0] * A + v[1] * (c * h - b * i) + v[2] * (b * f - c * e)) / det,
    (v[0] * B + v[1] * (a * i - c * g) + v[2] * (c * d - a * f)) / det,
    (v[0] * C + v[1] * (b * g - a * h) + v[2] * (a * e - b * d)) / det,
  ]
}

// On a plane the inverse depth is linear in the viewing ray (x, y, 1): 1/z = a·x + b·y + c.
// The plane that most of the `rim` depths ([x, y, 1/z] × n) agree with, to a relative depth
// of `tol`, fitted again to all that agree; null where fewer than `minShare` of them do.
function rimPlane(rim, n, tol, minShare, seed) {
  let state = seed >>> 0
  const pick = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * n)
  }
  const agrees = (p, k) =>
    Math.abs(p[0] * rim[3 * k] + p[1] * rim[3 * k + 1] + p[2] - rim[3 * k + 2]) < tol * rim[3 * k + 2]
  const stride = Math.max(1, Math.floor(n / SCORED))
  let best = null,
    bestCount = -1
  for (let t = 0; t < TRIES; t++) {
    const rows = [pick(), pick(), pick()]
    const p = solve3(
      rows.flatMap((k) => [rim[3 * k], rim[3 * k + 1], 1]),
      rows.map((k) => rim[3 * k + 2]),
    )
    if (!p) continue
    let count = 0
    for (let k = 0; k < n; k += stride) if (agrees(p, k)) count++
    if (count > bestCount) {
      best = p
      bestCount = count
    }
  }
  if (!best || bestCount < minShare * Math.ceil(n / stride)) return null
  // Least squares over the depths that agree.
  const m = new Array(9).fill(0),
    v = [0, 0, 0]
  for (let k = 0; k < n; k++) {
    if (!agrees(best, k)) continue
    const row = [rim[3 * k], rim[3 * k + 1], 1]
    for (let r = 0; r < 3; r++) {
      v[r] += row[r] * rim[3 * k + 2]
      for (let c = 0; c < 3; c++) m[3 * r + c] += row[r] * row[c]
    }
  }
  return solve3(m, v) ?? best
}

const noRefusals = () => ({ cut: 0, bare: 0, uneven: 0, step: 0, range: 0 })

/**
 * The flat regions of a filtered map that get a plane. `map`: { width, height, K, depth
 * (Float32, measured depths only, 0: none), rgb (3 B/px) }; `excluded`: 1 where a pixel is
 * masked or off its photo, or null. A region of at least DENSE_TUNING.flatFillMinPx flat,
 * clipped bright pixels without depth is taken when bright pixels with a depth lie along at
 * least flatFillEdge of its edge (within flatFillReachPx), at least flatFillInliers of their
 * depths agree with one plane to flatFillDepthTol, and no connected stretch of the edge longer
 * than flatFillStepPx has another surface beside it.
 * The two sizes in pixels are for a map flatFillRefLong long and go with its long side.
 * → { fills: [{ pixels: Int32Array, depths: Float32Array, normal: [x, y, z] }], refused: the
 * regions left empty, by reason }, a normal in the camera frame, facing the camera; depths
 * only within the map's own range.
 */
export function findFlatFills({ width: w, height: h, K, depth, rgb }, excluded = null) {
  const { flatFillMinPx, flatFillReachPx: reach, flatFillDepthTol, flatFillInliers, flatFillEdge } = DENSE_TUNING
  const { flatFillRimGreyMin, flatFillStepPx, flatFillStepTol, flatFillRefLong } = DENSE_TUNING
  // The sizes in pixels go with the map's long side, so that a region is the same share of
  // its photo at every quality; never below half of the sizes they were measured at.
  const scale = Math.max(0.5, Math.max(w, h) / flatFillRefLong)
  const minPx = flatFillMinPx * scale * scale,
    stepPx = flatFillStepPx * scale
  const n = w * h
  let near = Infinity,
    far = 0
  for (let i = 0; i < n; i++) {
    const d = depth[i]
    if (!(d > 0)) continue
    if (d < near) near = d
    if (d > far) far = d
  }
  const fills = []
  const refused = noRefusals()
  if (!(far > 0)) return { fills, refused }
  // state 1: flat and without depth, 2: taken into a region.
  const { grey, state } = flatPixels(
    depth,
    rgb,
    w,
    h,
    { maxSd: DENSE_TUNING.flatFillGreySd, minGrey: DENSE_TUNING.flatFillGreyMin },
    excluded,
  )
  const queue = localArray(Int32Array, n)
  // The region (its first pixel + 1) that last counted a pixel's depth as its own.
  const counted = localArray(Int32Array, n)
  for (let start = 0; start < n; start++) {
    if (state[start] !== 1) continue
    // The region, breadth first. Flat pixels keep a window's radius from the image's border,
    // so all four neighbours exist.
    let head = 0,
      tail = 0
    queue[tail++] = start
    state[start] = 2
    while (head < tail) {
      const i = queue[head++]
      for (const j of [i - 1, i + 1, i - w, i + w])
        if (state[j] === 1) {
          state[j] = 2
          queue[tail++] = j
        }
    }
    if (tail < minPx) continue
    // A region that reaches the border of the map is not all seen: its edge says nothing of
    // the far side, and it is often the part of an undistorted photo or a film frame that
    // holds no picture.
    let cut = false
    for (let q = 0; q < tail && !cut; q++) {
      const x = queue[q] % w,
        y = (queue[q] - x) / w
      cut = x <= RADIUS || y <= RADIUS || x >= w - 1 - RADIUS || y >= h - 1 - RADIUS
    }
    if (cut) {
      refused.cut++
      continue
    }
    const rim = [],
      edge = []
    let edgeWithDepth = 0
    for (let q = 0; q < tail; q++) {
      const i = queue[q]
      if (state[i - 1] && state[i + 1] && state[i - w] && state[i + w]) continue
      edge.push(i)
      const x = i % w,
        y = (i - x) / w
      let any = false
      for (let v = Math.max(0, y - reach); v <= Math.min(h - 1, y + reach); v++)
        for (let u = Math.max(0, x - reach); u <= Math.min(w - 1, x + reach); u++) {
          const k = v * w + u
          if (!(depth[k] > 0) || grey[k] < flatFillRimGreyMin) continue
          any = true
          if (counted[k] === start + 1) continue
          counted[k] = start + 1
          rim.push((u - K.cx) / K.fx, (v - K.cy) / K.fy, 1 / depth[k])
        }
      if (any) edgeWithDepth++
    }
    const count = rim.length / 3
    if (count < MIN_RIM || edgeWithDepth < flatFillEdge * edge.length) {
      refused.bare++
      continue
    }
    const plane = rimPlane(rim, count, flatFillDepthTol, flatFillInliers, start + 1)
    if (!plane) {
      refused.uneven++
      continue
    }
    const off = offPlane(edge, { depth, w, h, K }, plane, reach, flatFillStepTol)
    if (longestStretch(off, w) > stepPx) {
      refused.step++
      continue
    }
    const [a, b, c] = plane
    const inverse = new Float64Array(count)
    for (let k = 0; k < count; k++) inverse[k] = rim[3 * k + 2]
    const median = 1 / inverse.sort()[count >> 1]
    const lo = Math.max(near, (1 - REACH) * median),
      hi = Math.min(far, (1 + REACH) * median)
    const pixels = new Int32Array(tail),
      depths = new Float32Array(tail)
    let m = 0
    for (let q = 0; q < tail; q++) {
      const i = queue[q]
      const x = i % w
      const z = 1 / ((a * (x - K.cx)) / K.fx + (b * ((i - x) / w - K.cy)) / K.fy + c)
      if (!(z >= lo && z <= hi)) continue
      pixels[m] = i
      depths[m] = z
      m++
    }
    if (!m) {
      refused.range++
      continue
    }
    const length = Math.hypot(a, b, c)
    fills.push({
      pixels: pixels.slice(0, m),
      depths: depths.slice(0, m),
      normal: [-a / length, -b / length, -c / length],
    })
  }
  return { fills, refused }
}

// The filled depths of a map as a plane of their own, 0 elsewhere.
function fillPlane(fills, pixels) {
  const out = new Float32Array(pixels)
  for (const f of fills) for (let k = 0; k < f.pixels.length; k++) out[f.pixels[k]] = f.depths[k]
  return out
}

// The corners of the frustum slice that a map's fills span (denseGeometry.js sliceCorners,
// for the filled depths alone).
function fillCorners(meta, fills) {
  const low = [Infinity, Infinity, Infinity],
    high = [-Infinity, -Infinity, -Infinity]
  for (const { pixels, depths } of fills)
    for (let k = 0; k < pixels.length; k++) {
      const u = pixels[k] % meta.width
      const at = [u, (pixels[k] - u) / meta.width, depths[k]]
      for (let j = 0; j < 3; j++) {
        low[j] = Math.min(low[j], at[j])
        high[j] = Math.max(high[j], at[j])
      }
    }
  const corners = []
  for (const d of [low[2], high[2]])
    for (const u of [low[0], high[0]]) for (const v of [low[1], high[1]]) corners.push(unprojectPixel(meta, u, v, d))
  return corners
}

/**
 * The maps whose fills judging the maps `refs` may ask for: themselves, and those with a fill
 * whose camera can see the slice a ref's fills span. `found[i]`: map i's fills, or none.
 * → map indices.
 */
export function fillNeighbours(refs, metas, found) {
  const needed = new Set(refs)
  for (const r of refs) {
    if (!found[r]?.length) continue
    const corners = fillCorners(metas[r], found[r])
    for (let i = 0; i < metas.length; i++)
      if (found[i]?.length && !needed.has(i) && !sliceMisses(corners, metas[i])) needed.add(i)
  }
  return [...needed]
}

/**
 * The fills of map `mi` that the other maps allow (geomFilter.js judgeFilledDepths).
 * `metas`: the cameras of all maps; `found[i]`: map i's fills as findFlatFills gave them;
 * `measured(i)`: map i's measured depth plane, which may be read on demand.
 * → { fills, dropped: the pixels taken out of them }
 */
export async function judgeFlatFills(mi, metas, found, measured, settings = {}) {
  const own = found[mi]
  if (!own?.length) return { fills: [], dropped: 0 }
  const planeOf = (i) => (found[i]?.length ? fillPlane(found[i], metas[i].width * metas[i].height) : null)
  const drop = await judgeFilledDepths(mi, metas, planeOf(mi), { measured, filled: planeOf }, filterSettings(settings))
  let dropped = 0
  const fills = own.flatMap(({ pixels, depths, normal }) => {
    const keep = [...pixels.keys()].filter((k) => !drop[pixels[k]])
    dropped += pixels.length - keep.length
    return keep.length
      ? [{ pixels: Int32Array.from(keep, (k) => pixels[k]), depths: Float32Array.from(keep, (k) => depths[k]), normal }]
      : []
  })
  return { fills, dropped }
}

/** Puts the fills of a map's flat regions into its planes in memory: depth, cost (FILLED_COST,
 *  which says that the pixel was not measured) and, where the map has them, normals. */
export function applyFlatFills({ depth, cost, normals }, fills) {
  for (const { pixels, depths, normal } of fills) {
    const oct = normals && isOct(normals) ? encodeOctNormals(Float32Array.from(normal)) : null
    for (let k = 0; k < pixels.length; k++) {
      const i = pixels[k]
      depth[i] = depths[k]
      cost[i] = FILLED_COST
      if (oct) {
        normals[2 * i] = oct[0]
        normals[2 * i + 1] = oct[1]
      } else if (normals) normals.set(normal, 3 * i)
    }
  }
}

/** The counts of a run's fills, zeroed; `addFillCounts` sums into them. */
export const emptyFillCounts = () => ({ pixels: 0, regions: 0, dropped: 0, ...noRefusals() })

export function addFillCounts(into, { fills = [], refused = {}, dropped = 0 }) {
  into.pixels += fills.reduce((s, f) => s + f.pixels.length, 0)
  into.regions += fills.length
  into.dropped += dropped
  for (const [reason, count] of Object.entries(refused)) into[reason] += count
  return into
}

// Why a flat region stays empty, as the run's line says it (`addFillCounts` keys).
const REASONS = {
  cut: 'at the border of the photo',
  bare: 'with too few depths along the edge',
  uneven: 'with edges on no one plane',
  step: 'with another surface beside a stretch of the edge',
  range: 'with a plane outside the depths of the photo',
}

/** The lines a run logs of its fills (`counts`: emptyFillCounts). */
export function logFlatFill(log, counts) {
  const refused = Object.entries(REASONS).filter(([reason]) => counts[reason] > 0)
  if (!counts.regions && !refused.length && !counts.dropped) return
  const left = refused.map(([reason, words]) => `${counts[reason].toLocaleString('en')} ${words}`).join(', ')
  log(
    `Fill clipped surfaces: ${pluralize(counts.regions, 'flat region')} filled with the plane around it ` +
      `(${counts.pixels.toLocaleString('en')} px)` +
      (counts.dropped
        ? `; ${counts.dropped.toLocaleString('en')} filled px removed again, as the other photos did not allow them`
        : '') +
      (left ? `; left empty: ${left}` : ''),
    'info',
  )
}
