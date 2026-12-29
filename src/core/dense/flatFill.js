// A large surface with no texture in the photos, a clipped white roof or a painted wall, has no
// depth: every matching window on it is flat, so no view can measure it. Where the depths
// around such a region lie on one plane, the region gets that plane. The idea of fitting planes
// to the textureless regions of a view is that of Romanoni and Matteucci, "TAPA-MVS:
// Textureless-Aware PatchMatch Multi-View Stereo" (2019). Runs on a map after the cross-view
// filter, on that map alone, so it does not depend on the order of the maps or on the number
// of workers. Pure.

import { DENSE_TUNING } from '../tuning.js'
import { boolOpt } from './denseOptions.js'
import { FILLED_COST } from './depthMapCodec.js'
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

/** Whether the depth filter fills flat regions: the run's `flatFill` (bench), else tuning.js,
 *  and never in an object capture, whose flat regions are often the backdrop around the
 *  object: planes fitted there floated in space the other photos saw into. */
export const flatFillOn = (settings = {}) =>
  settings.sceneType !== 'object' && boolOpt(settings.flatFill, DENSE_TUNING.flatFill)

// Bytes the fill of one map holds: its planes as read for it (depth 4, colours 3, the stored
// depth, cost and normals 6) and the search (grey 1, state 1, queue 4, rim marks 4).
export const flatFillBytes = (pixels) => 23 * pixels

// The pixels without a depth whose window has a grey spread under `maxSd`, from running
// column sums: integers, so the same on every run.
function flatPixels(depth, rgb, w, h, maxSd, excluded) {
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
  if (w < size || h < size) return state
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
      if (!(depth[i] > 0) && !excluded?.[i] && WINDOW * s2 - s * s <= limit) state[i] = 1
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
  return state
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

/**
 * The flat regions of a filtered map that get a plane. `map`: { width, height, K, depth
 * (Float32, 0: none), rgb (3 B/px) }; `excluded`: 1 where a pixel is masked or off its photo,
 * or null. A region of at least DENSE_TUNING.flatFillMinPx flat pixels without depth is taken
 * when depths lie along at least flatFillEdge of its edge (within flatFillReachPx) and at least
 * flatFillInliers of them agree with one plane to flatFillDepthTol.
 * → { fills: [{ pixels: Int32Array, depths: Float32Array, normal: [x, y, z] }], refused }, a
 * normal in the camera frame, facing the camera; depths only within the map's own range.
 */
export function findFlatFills({ width: w, height: h, K, depth, rgb }, excluded = null) {
  const { flatFillMinPx, flatFillReachPx: reach, flatFillDepthTol, flatFillInliers, flatFillEdge } = DENSE_TUNING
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
  let refused = 0
  if (!(far > 0)) return { fills, refused }
  // 1: flat and without depth, 2: taken into a region.
  const state = flatPixels(depth, rgb, w, h, DENSE_TUNING.flatFillGreySd, excluded)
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
    if (tail < flatFillMinPx) continue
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
      refused++
      continue
    }
    const rim = []
    let edge = 0,
      edgeWithDepth = 0
    for (let q = 0; q < tail; q++) {
      const i = queue[q]
      if (state[i - 1] && state[i + 1] && state[i - w] && state[i + w]) continue
      edge++
      const x = i % w,
        y = (i - x) / w
      let any = false
      for (let v = Math.max(0, y - reach); v <= Math.min(h - 1, y + reach); v++)
        for (let u = Math.max(0, x - reach); u <= Math.min(w - 1, x + reach); u++) {
          const k = v * w + u
          if (!(depth[k] > 0)) continue
          any = true
          if (counted[k] === start + 1) continue
          counted[k] = start + 1
          rim.push((u - K.cx) / K.fx, (v - K.cy) / K.fy, 1 / depth[k])
        }
      if (any) edgeWithDepth++
    }
    const count = rim.length / 3
    const plane =
      count >= MIN_RIM && edgeWithDepth >= flatFillEdge * edge
        ? rimPlane(rim, count, flatFillDepthTol, flatFillInliers, start + 1)
        : null
    if (!plane) {
      refused++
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
      refused++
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

/** What fills added: { pixels, regions }. */
export const fillCounts = (fills) => ({
  pixels: fills.reduce((s, f) => s + f.pixels.length, 0),
  regions: fills.length,
})

/** The line a run logs of its fills (`counts`: { pixels, regions, refused }). */
export function logFlatFill(log, { pixels, regions, refused }) {
  if (!regions) return
  log(
    `Depth filter: ${pluralize(regions, 'flat region')} without a depth filled with the plane around it ` +
      `(${pixels.toLocaleString('en')} px); ${refused.toLocaleString('en')} left empty, their edges on no one plane`,
    'info',
  )
}
