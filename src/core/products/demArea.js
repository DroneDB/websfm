// The area a top-surface DEM covers, and the fill of its gaps. Pure and deterministic.
//
// The area is what the photos survey: inside the convex outline of the measured cells and
// seen by at least `views` photos, worked out on a coarse grid so its border is smooth,
// together with the measured ground of the cloud's dense core. Every gap inside it is
// filled from the measured cells around it; a filled cell is not a measured one (the
// DEM's support records it). Nothing measured in the dense core is ever left out: the
// area only adds to it.

import { convexHull } from '../ocr/quad.js'
import { polygonSpans } from './polygonSpans.js'
import { middleOf } from './demSurface.js'
import { DEM_SURFACE_TUNING as T } from '../tuning.js'

/** Working memory of completeSurface: per cell of the grid (its marks, the cells beside
 *  a height and the two walks over its parts), and per empty cell it fills (the list, the
 *  height and the distance found in each of eight directions, the medians, the smoothing
 *  and the rim of a level gap). */
export const AREA_BYTES_PER_CELL = 16
export const FILL_BYTES_PER_EMPTY_CELL = 72
/** Working memory of surveyArea: its coarse grid is at most 2 × `areaSide` cells a side. */
export const SURVEY_BYTES = (2 * T.areaSide + 1) ** 2 * 100

// Heights are summed as whole steps of this size, so a sum does not depend on the order
// of the points.
const Z_STEP = 1 / 1024

/** → (P, up) → whether at least `views` of the cameras see the ground point P (SfM world),
 *  `up` the unit vertical there. cameras: [{ R, t, K, width?, height? }]. */
export function seenBy(cameras, views) {
  const cos = Math.cos((T.seeTiltDeg * Math.PI) / 180)
  const list = cameras.map(({ R, t, K, width, height }) => {
    const w = width > 0 ? width : 2 * K.cx,
      h = height > 0 ? height : 2 * K.cy
    return {
      R,
      t,
      K,
      u0: T.seeMargin * w,
      u1: (1 - T.seeMargin) * w,
      v0: T.seeMargin * h,
      v1: (1 - T.seeMargin) * h,
      // the camera centre, −Rᵀt
      C: [0, 1, 2].map((k) => -(R[0][k] * t[0] + R[1][k] * t[1] + R[2][k] * t[2])),
    }
  })
  return (P, up) => {
    let seen = 0
    for (const m of list) {
      const { R, t, K, C } = m
      const z = R[2][0] * P[0] + R[2][1] * P[1] + R[2][2] * P[2] + t[2]
      if (!(z > 0)) continue
      const u = (K.fx * (R[0][0] * P[0] + R[0][1] * P[1] + R[0][2] * P[2] + t[0])) / z + K.cx
      const v = (K.fy * (R[1][0] * P[0] + R[1][1] * P[1] + R[1][2] * P[2] + t[1])) / z + K.cy
      if (!(u >= m.u0 && u <= m.u1 && v >= m.v0 && v <= m.v1)) continue
      const dx = C[0] - P[0],
        dy = C[1] - P[1],
        dz = C[2] - P[2]
      if (!(up[0] * dx + up[1] * dy + up[2] * dz >= cos * Math.hypot(dx, dy, dz))) continue
      if (++seen >= views) return true
    }
    return false
  }
}

// The points per coarse cell and the mean height of those that have some.
function coarsePoints(chunks, count, { x0, y0, cell, nx, ny }) {
  const held = new Uint32Array(nx * ny),
    sum = new Float64Array(nx * ny)
  for (let ci = 0, left = count; left > 0 && ci < chunks.length; ci++) {
    const c = chunks[ci],
      m = Math.min(left, c.length / 3)
    for (let j = 0; j < 3 * m; j += 3) {
      const col = Math.floor((c[j] - x0) / cell),
        row = Math.floor((c[j + 1] - y0) / cell)
      if (!(col >= 0 && row >= 0 && col < nx && row < ny) || !Number.isFinite(c[j + 2])) continue
      held[row * nx + col]++
      sum[row * nx + col] += Math.round(c[j + 2] / Z_STEP)
    }
    left -= m
  }
  return { held, sum }
}

// The points a typical point shares its coarse cell with (the point-weighted median).
function typicalHeld(held) {
  const counts = Array.from(held)
    .filter((v) => v > 0)
    .sort((a, b) => b - a)
  const total = counts.reduce((n, v) => n + v, 0)
  let acc = 0
  for (const v of counts) if ((acc += v) >= total / 2) return v
  return 0
}

// A 0/1 plane eroded (`all`) or dilated by its 3×3 neighbourhood; outside the plane is 0.
function morph(src, nx, ny, all) {
  const out = new Uint8Array(nx * ny)
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      let hit = all ? 1 : 0
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx,
            yy = y + dy
          const v = xx >= 0 && yy >= 0 && xx < nx && yy < ny ? src[yy * nx + xx] : 0
          if (all) hit &= v
          else hit |= v
        }
      out[y * nx + x] = hit
    }
  return out
}

// Call `visit` with the cells of each 4-connected component of the set cells of a plane,
// in the order of their first cells. The array is one buffer, used again for the next.
function eachComponent(mask, width, height, visit) {
  const n = width * height
  const seen = new Uint8Array(n)
  const queue = new Int32Array(n)
  for (let first = 0; first < n; first++) {
    if (seen[first] || !mask[first]) continue
    let head = 0,
      tail = 0
    const take = (j) => {
      if (!seen[j] && mask[j]) {
        seen[j] = 1
        queue[tail++] = j
      }
    }
    seen[first] = 1
    queue[tail++] = first
    while (head < tail) {
      const k = queue[head++],
        x = k % width
      if (x > 0) take(k - 1)
      if (x < width - 1) take(k + 1)
      if (k >= width) take(k - width)
      if (k < n - width) take(k + width)
    }
    visit(queue.subarray(0, tail))
  }
}

// The mean of a plane over the square of `r` cells around each one; outside the plane
// counts as 0, or with `inside` not at all.
function blur(src, nx, ny, r, inside = false) {
  const out = new Float32Array(nx * ny)
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      let sum = 0,
        count = 0
      for (let dy = -r; dy <= r; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx,
            yy = y + dy
          if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue
          sum += src[yy * nx + xx]
          count++
        }
      out[y * nx + x] = sum / (inside ? count : (2 * r + 1) ** 2)
    }
  return out
}

/**
 * The surveyed area of a cloud in a product frame.
 *   chunks, count: packed xyz in the frame (core/bufferLimit.js posChunks)
 *   core: the cloud's dense core (dem.js coreExtent); the area reaches up to half its
 *         size past it
 *   cameras, toSfm: the photos that survey it, and the frame's map back to their space
 *   views: the photos a cell needs
 *   inRegion(P): a Region's test of a point of SfM world, when one limits the run
 *   side: cells of the coarse grid along the core's longer side (fewer is faster and
 *         places the border more coarsely)
 * → { bounds: { minX, minY, maxX, maxY }, covers(x, y), holds(x, y) } | null where the
 *   photos do not survey the cloud from above (fewer than half of the measured cells of
 *   its core pass): a scan of an object or of walls has no such area. `bounds` take in the
 *   area and the dense core; `holds` is where nothing measured is cut: in the core's box,
 *   on a cell of the coarse grid with enough points or beside one.
 */
export function surveyArea({ chunks, count, core, cameras, toSfm, views, inRegion = null, side = T.areaSide }) {
  const w = core.maxX - core.minX,
    h = core.maxY - core.minY
  const cell = Math.max(w, h) / side
  if (!(cell > 0) || !cameras?.length) return null
  const x0 = core.minX - w / 2,
    y0 = core.minY - h / 2
  const nx = Math.max(1, Math.ceil((2 * w) / cell)),
    ny = Math.max(1, Math.ceil((2 * h) / cell))
  const grid = { x0, y0, cell, nx, ny }
  const { held, sum } = coarsePoints(chunks, count, grid)
  const least = Math.max(1, Math.ceil(0.02 * typicalHeld(held)))
  const height = new Float32Array(nx * ny).fill(NaN)
  const measured = new Uint8Array(nx * ny)
  const unknown = new Uint8Array(nx * ny)
  for (let i = 0; i < nx * ny; i++) {
    if (held[i]) height[i] = (sum[i] / held[i]) * Z_STEP
    measured[i] = held[i] >= least ? 1 : 0
    unknown[i] = held[i] ? 0 : 1
  }
  // A height for every coarse cell, from those around it, to look at it from the photos.
  fillGaps(height, unknown, nx, ny, { step: 0, levelCells: Infinity })
  // Looked at at the mean height of its neighbourhood: single crowns and roofs do not move
  // the border in and out.
  const level = blur(height, nx, ny, 2, true)
  const sees = seenBy(cameras, views)
  const seen = new Uint8Array(nx * ny)
  for (let row = 0; row < ny; row++)
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col
      const x = x0 + (col + 0.5) * cell,
        y = y0 + (row + 0.5) * cell
      const P = toSfm([x, y, level[i]]),
        Q = toSfm([x, y, level[i] + 1])
      const up = [Q[0] - P[0], Q[1] - P[1], Q[2] - P[2]]
      const length = Math.hypot(...up) || 1
      if (inRegion && !inRegion(P)) continue
      seen[i] = sees(P, [up[0] / length, up[1] / length, up[2] / length]) ? 1 : 0
    }
  const inBox = (x, y) => x >= core.minX && x <= core.maxX && y >= core.minY && y <= core.maxY
  const ground = new Uint8Array(nx * ny) // the measured cells of the dense core
  let inCore = 0,
    surveyed = 0
  // The outline is the hull of the cells that are measured and seen: of each row, the
  // first and the last of them.
  const corners = []
  for (let row = 0; row < ny; row++) {
    const y = y0 + (row + 0.5) * cell
    let first = -1,
      last = -1
    for (let col = 0; col < nx; col++) {
      const i = row * nx + col
      if (!measured[i]) continue
      if (inBox(x0 + (col + 0.5) * cell, y)) {
        ground[i] = 1
        inCore++
        surveyed += seen[i]
      }
      if (!seen[i]) continue
      if (first < 0) first = col
      last = col
    }
    if (first >= 0) corners.push([first, row], [first, row + 1], [last + 1, row], [last + 1, row + 1])
  }
  if (!(surveyed * 2 >= inCore) || corners.length < 3) return null
  // The dense core is its measured ground, not its whole box: the empty corners of a
  // site that lies askew are not of it.
  const near = morph(ground, nx, ny, false)
  const holds = (x, y) => {
    const col = Math.floor((x - x0) / cell),
      row = Math.floor((y - y0) / cell)
    return inBox(x, y) && col >= 0 && row >= 0 && col < nx && row < ny && near[row * nx + col] === 1
  }
  const area = new Uint8Array(nx * ny)
  polygonSpans(
    [convexHull(corners)],
    (row, c0, c1) => {
      for (let col = c0; col <= c1; col++) area[row * nx + col] = seen[row * nx + col]
    },
    { width: nx, height: ny },
  )
  for (let i = 0; i < nx * ny; i++) area[i] |= ground[i]
  // No thin spur of the border, and no small part on its own unless it is measured ground.
  const opened = morph(morph(area, nx, ny, true), nx, ny, false)
  const parts = []
  eachComponent(opened, nx, ny, (cells) => parts.push({ cells: cells.slice(), ground: cells.some((k) => ground[k]) }))
  const largest = parts.reduce((n, p) => Math.max(n, p.cells.length), 0)
  const kept = new Uint8Array(nx * ny)
  for (const p of parts)
    if (p.ground || p.cells.length >= T.areaPartShare * largest) for (const k of p.cells) kept[k] = 1
  // Smoothed over the same ground on a coarser grid.
  const share = blur(kept, nx, ny, Math.max(1, Math.round((T.outlineSmooth * side) / T.areaSide)))
  let c0 = nx,
    c1 = -1,
    r0 = ny,
    r1 = -1
  for (let row = 0; row < ny; row++)
    for (let col = 0; col < nx; col++) {
      if (share[row * nx + col] < 0.5) continue
      c0 = Math.min(c0, col)
      c1 = Math.max(c1, col)
      r0 = Math.min(r0, row)
      r1 = Math.max(r1, row)
    }
  if (c1 < 0) return null
  const at = (col, row) => (col >= 0 && row >= 0 && col < nx && row < ny ? share[row * nx + col] : 0)
  return {
    bounds: {
      minX: Math.min(core.minX, x0 + c0 * cell),
      maxX: Math.max(core.maxX, x0 + (c1 + 1) * cell),
      minY: Math.min(core.minY, y0 + r0 * cell),
      maxY: Math.max(core.maxY, y0 + (r1 + 1) * cell),
    },
    holds,
    covers(x, y) {
      const fx = (x - x0) / cell - 0.5,
        fy = (y - y0) / cell - 0.5
      const col = Math.floor(fx),
        row = Math.floor(fy),
        tx = fx - col,
        ty = fy - row
      const low = at(col, row) * (1 - tx) + at(col + 1, row) * tx
      const high = at(col, row + 1) * (1 - tx) + at(col + 1, row + 1) * tx
      return low * (1 - ty) + high * ty >= 0.5
    },
  }
}

// The heights beside the cells of a part, one for each side that touches one. → how many;
// written into `out` where it is given.
function rimOf(data, target, width, height, cells, out = null) {
  let n = 0
  for (const k of cells) {
    const x = k % width
    for (let side = 0; side < 4; side++) {
      const j =
        side === 0
          ? x > 0
            ? k - 1
            : -1
          : side === 1
            ? x < width - 1
              ? k + 1
              : -1
            : k + (side === 2 ? -width : width)
      if (j < 0 || j >= width * height || target[j] || Number.isNaN(data[j])) continue
      if (out) out[n] = data[j]
      n++
    }
  }
  return n
}

// A gap whose low rim is level is filled level with it. → the cells it took.
function fillLevel(data, target, width, height, step, levelCells) {
  let taken = 0
  eachComponent(target, width, height, (cells) => {
    if (cells.length < levelCells) return
    const rim = new Float32Array(rimOf(data, target, width, height, cells))
    if (!rim.length) return
    rimOf(data, target, width, height, cells, rim)
    rim.sort()
    const low = rim[Math.floor(0.1 * (rim.length - 1))]
    // Those within a step of the low height are one run of the sorted rim.
    let from = 0,
      to = rim.length
    while (from < to && low - rim[from] > step) from++
    while (to > from && rim[to - 1] - low > step) to--
    if (!(to - from >= T.levelShare * rim.length)) return
    const level = rim[from + ((to - from) >> 1)]
    for (const k of cells) {
      data[k] = level
      target[k] = 0
    }
    taken += cells.length
  })
  return taken
}

// The eight directions, as cell offsets: along the row from the left and from the right,
// the three of the rows above, the three of the rows below.
const RAYS = [
  [-1, 0],
  [1, 0],
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 1],
  [0, 1],
  [1, 1],
]

// The first height along each of the eight directions from each cell of `list` (ascending),
// each handed to `add(i, height, steps, ray)`, `steps` cells along RAYS[ray]: one pass down
// the rows (west, east and the three from above), one up (the three from below), each
// holding one row per direction.
function firstHeights(data, width, height, list, add) {
  const n = list.length
  // Along the row, from the left and from the right: the last height passed and its column.
  const along = (row, from, to) => {
    if (from === to) return
    const base = row * width
    let v = NaN,
      at = 0
    for (let col = 0, i = from; i < to; col++) {
      if (list[i] === base + col) {
        add(i, v, col - at, 0)
        i++
      }
      if (data[base + col] === data[base + col]) {
        v = data[base + col]
        at = col
      }
    }
    v = NaN
    for (let col = width - 1, i = to - 1; i >= from; col--) {
      if (list[i] === base + col) {
        add(i, v, at - col, 1)
        i--
      }
      if (data[base + col] === data[base + col]) {
        v = data[base + col]
        at = col
      }
    }
  }
  const sweep = (dy) => {
    // One direction a column offset: from the left (−1), straight (0), from the right (1).
    const state = [-1, 0, 1].map((dx) => ({
      dx,
      ray: (dy > 0 ? 3 : 6) + dx,
      value: new Float32Array(width).fill(NaN),
      far: new Int32Array(width),
      nextValue: new Float32Array(width),
      nextFar: new Int32Array(width),
    }))
    let i = dy > 0 ? 0 : n
    for (let r = 0; r < height; r++) {
      const row = dy > 0 ? r : height - 1 - r
      let from, to
      if (dy > 0) {
        from = i
        while (i < n && list[i] < (row + 1) * width) i++
        to = i
      } else {
        to = i
        while (i > 0 && list[i - 1] >= row * width) i--
        from = i
      }
      if (r > 0) {
        const before = row - dy
        for (const s of state) {
          for (let col = 0; col < width; col++) {
            const c = col + s.dx
            let v = NaN,
              d = 0
            if (c >= 0 && c < width) {
              v = data[before * width + c]
              if (v === v) d = 1
              else {
                v = s.value[c]
                d = s.far[c] + 1
              }
            }
            s.nextValue[col] = v
            s.nextFar[col] = d
          }
          ;[s.value, s.nextValue] = [s.nextValue, s.value]
          ;[s.far, s.nextFar] = [s.nextFar, s.far]
          for (let k = from; k < to; k++) {
            const col = list[k] - row * width
            add(k, s.value[col], s.far[col], s.ray)
          }
        }
      }
      if (dy > 0) along(row, from, to)
    }
  }
  sweep(1)
  sweep(-1)
}

// The length of a step along each ray.
const RAY_STEP = RAYS.map(([dx, dy]) => Math.hypot(dx, dy))

// How far past a first height the rim's own climb is taken, in cells.
const RIM_CELLS = 4
// The heights left out of the plane before it is given up: single tall things on a rim.
const OUTLIERS = 2

// The least-squares plane z = mz + b (x - mx) + c (y - my) through the heights `z[k]` at
// (x[k], y[k]) with keep[k], k < found; a line along the longer axis where they are in one.
function fitPlane(x, y, z, keep, found) {
  let n = 0,
    mx = 0,
    my = 0,
    mz = 0
  for (let k = 0; k < found; k++) {
    if (!keep[k]) continue
    n++
    mx += x[k]
    my += y[k]
    mz += z[k]
  }
  mx /= n
  my /= n
  mz /= n
  let xx = 0,
    xy = 0,
    yy = 0,
    xz = 0,
    yz = 0
  for (let k = 0; k < found; k++) {
    if (!keep[k]) continue
    const dx = x[k] - mx,
      dy = y[k] - my,
      dz = z[k] - mz
    xx += dx * dx
    xy += dx * dy
    yy += dy * dy
    xz += dx * dz
    yz += dy * dz
  }
  let b = 0,
    c = 0
  const det = xx * yy - xy * xy
  if (det > 1e-9 * (xx + yy) ** 2) {
    b = (xz * yy - yz * xy) / det
    c = (yz * xx - xz * xy) / det
  } else if (xx >= yy && xx > 0) b = xz / xx
  else if (yy > 0) c = yz / yy
  return { mx, my, mz, b, c }
}

// The kept height farthest from the plane, and how far.
function farthest(x, y, z, keep, found, { mx, my, mz, b, c }) {
  let at = -1,
    off = 0
  for (let k = 0; k < found; k++) {
    if (!keep[k]) continue
    const r = Math.abs(z[k] - mz - b * (x[k] - mx) - c * (y[k] - my))
    if (r > off) {
      off = r
      at = k
    }
  }
  return { at, off }
}

// Whether the rims of the kept heights climb as the plane does, taken together: the height
// further out on each ray (pairs[k], or -1) against the plane's climb to it. Two levels
// either side of a gap are on a plane too, but are flat where it climbs; a rough slope is
// rough about the plane's climb. Climbs too small to tell the two apart count as agreeing.
function climbsAlike(x, y, z, keep, found, pairs, { b, c }, surface) {
  let seen = 0,
    square = 0,
    n = 0
  for (let k = 0; k < found; k++) {
    const j = pairs[k]
    if (j < 0 || !keep[k]) continue
    const climb = b * (x[j] - x[k]) + c * (y[j] - y[k])
    seen += climb * (z[j] - z[k])
    square += climb * climb
    n++
  }
  return !(square > n * (surface / 4) ** 2) || seen >= square / 2
}

// The height at a cell of the plane through the first `found` of the heights `z` at the
// offsets (x, y) from it, held to their range; NaN where they are not one surface: after
// the OUTLIERS farthest are left out, one is still farther than `surface` from the plane,
// or the rims do not climb as it does.
function planeAt(x, y, z, found, pairs, keep, surface) {
  keep.fill(1, 0, found)
  let plane = fitPlane(x, y, z, keep, found)
  for (let out = 0; out < OUTLIERS && found - out > 3; out++) {
    const worst = farthest(x, y, z, keep, found, plane)
    if (!(worst.off > surface)) break
    keep[worst.at] = 0
    plane = fitPlane(x, y, z, keep, found)
  }
  if (farthest(x, y, z, keep, found, plane).off > surface) return NaN
  if (!climbsAlike(x, y, z, keep, found, pairs, plane, surface)) return NaN
  let lo = Infinity,
    hi = -Infinity
  for (let k = 0; k < found; k++)
    if (keep[k]) {
      lo = Math.min(lo, z[k])
      hi = Math.max(hi, z[k])
    }
  return Math.min(hi, Math.max(lo, plane.mz - plane.b * plane.mx - plane.c * plane.my))
}

// The inverse-distance mean of the first height in each direction. NaN where none was
// found. → { value, nearest }
function meanAround(data, width, height, list) {
  const n = list.length
  const value = new Float32Array(n).fill(NaN),
    nearest = new Float32Array(n).fill(Infinity)
  const sum = new Float64Array(n),
    weight = new Float64Array(n)
  firstHeights(data, width, height, list, (i, v, steps, ray) => {
    if (v !== v) return
    const d = steps * RAY_STEP[ray]
    const w = 1 / (d * d)
    if (d < nearest[i]) nearest[i] = d
    sum[i] += w * v
    weight[i] += w
  })
  for (let i = 0; i < n; i++) if (weight[i] > 0) value[i] = sum[i] / weight[i]
  return { value, nearest }
}

// A height for each cell of a gap from the first heights around it: where they are one
// surface (planeAt, within `surface`), that surface carried across; else they are several,
// and the cell takes a low one of them, the one with `rank` of eight lower (with fewer
// found, as many in that proportion): the background, not a slope up to what stands in
// front of it. `several` marks those.
// The first heights of a step between two levels are on a plane too, so each rim is also
// looked at RIM_CELLS further out: a slope climbs there as the plane does, a level does not.
// → { value, nearest, several }
function heightsAround(data, width, height, list, rank, surface) {
  const n = list.length
  const heights = new Float32Array(8 * n).fill(NaN),
    steps = new Uint16Array(8 * n)
  firstHeights(data, width, height, list, (i, v, d, ray) => {
    heights[8 * i + ray] = v
    steps[8 * i + ray] = Math.min(65535, d)
  })
  const value = new Float32Array(n).fill(NaN),
    nearest = new Float32Array(n).fill(Infinity),
    several = new Uint8Array(n)
  const x = new Float64Array(16),
    y = new Float64Array(16),
    z = new Float64Array(16),
    first = new Float64Array(8),
    pairs = new Int8Array(8),
    ofRay = new Int8Array(8),
    keep = new Uint8Array(8)
  for (let i = 0; i < n; i++) {
    const col = list[i] % width,
      row = (list[i] / width) | 0
    let m = 0
    for (let ray = 0; ray < 8; ray++) {
      ofRay[ray] = -1
      const v = heights[8 * i + ray]
      if (v !== v) continue
      const d = steps[8 * i + ray]
      x[m] = RAYS[ray][0] * d
      y[m] = RAYS[ray][1] * d
      ofRay[ray] = m
      pairs[m] = -1
      z[m++] = v
      nearest[i] = Math.min(nearest[i], d * RAY_STEP[ray])
    }
    if (!m) continue
    const found = m
    for (let k = 0; k < found; k++) first[k] = z[k]
    for (let ray = 0; ray < 8; ray++) {
      if (heights[8 * i + ray] !== heights[8 * i + ray]) continue
      const far = steps[8 * i + ray] + RIM_CELLS,
        xx = col + RAYS[ray][0] * far,
        yy = row + RAYS[ray][1] * far
      if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue
      const v = data[yy * width + xx]
      if (v !== v) continue
      pairs[ofRay[ray]] = m
      x[m] = RAYS[ray][0] * far
      y[m] = RAYS[ray][1] * far
      z[m++] = v
    }
    value[i] = planeAt(x, y, z, found, pairs, keep, surface)
    if (!Number.isNaN(value[i])) continue
    several[i] = 1
    value[i] = first.subarray(0, found).sort()[Math.floor((rank * found) / 8)]
  }
  return { value, nearest, several }
}

// Each cell of `list` takes the median of the square of `radius` cells around it, `passes`
// times: it takes away the lines the eight directions leave where neighbouring cells took
// their heights from different ones, and keeps the steps between two surfaces.
function medianCells(data, width, height, list, passes, radius) {
  const next = new Float32Array(list.length),
    around = new Float32Array((2 * radius + 1) ** 2)
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < list.length; i++) {
      const k = list[i],
        x = k % width,
        y = (k / width) | 0
      let n = 0
      for (let yy = Math.max(0, y - radius); yy <= Math.min(height - 1, y + radius); yy++)
        for (let xx = Math.max(0, x - radius); xx <= Math.min(width - 1, x + radius); xx++) {
          const v = data[yy * width + xx]
          if (v !== v) continue
          let j = n++
          for (; j > 0 && around[j - 1] > v; j--) around[j] = around[j - 1]
          around[j] = v
        }
      next[i] = middleOf(around, n, data[k])
    }
    for (let i = 0; i < list.length; i++) data[list[i]] = next[i]
  }
}

// Jacobi steps of the cells of `list` towards the mean of those of their four neighbours
// that are within `surface` of them: heights farther apart are two surfaces.
function smooth(data, width, height, list, steps, surface, onStep = () => {}) {
  const next = new Float32Array(list.length)
  const n = width * height
  for (let s = 0; s < steps; s++) {
    onStep(s / steps)
    for (let i = 0; i < list.length; i++) {
      const k = list[i],
        x = k % width
      let total = 0,
        count = 0
      for (let side = 0; side < 4; side++) {
        const j =
          side === 0
            ? x > 0
              ? k - 1
              : -1
            : side === 1
              ? x < width - 1
                ? k + 1
                : -1
              : k + (side === 2 ? -width : width)
        if (j < 0 || j >= n || !(Math.abs(data[j] - data[k]) <= surface)) continue
        total += data[j]
        count++
      }
      next[i] = count ? total / count : data[k]
    }
    for (let i = 0; i < list.length; i++) data[list[i]] = next[i]
  }
}

/**
 * Fill the empty cells marked in `target` (1; their data is NaN) from the heights around
 * them. A large gap whose low rim is level (within `step`) is filled level: the water of a
 * pond from its shore. The others take the inverse-distance mean of the first height in
 * each of eight directions, or with `rank` (heightsAround) the plane through those heights,
 * and where they are several surfaces the one with `rank` lower ones and the median of the
 * cells around it. Then they are smoothed with the neighbours within `surface` of them,
 * those far from any height longer. Writes into `data`; → the number of cells filled.
 * `stats.several` counts the cells filled as between surfaces; `onStep(share)` hears how
 * far the fill has come.
 */
export function fillGaps(
  data,
  target,
  width,
  height,
  { step, levelCells = T.levelCells, rank = null, surface = Infinity, stats = null, onStep = () => {} } = {},
) {
  const left = Uint8Array.from(target)
  let filled = levelCells < Infinity ? fillLevel(data, left, width, height, step, levelCells) : 0
  let n = 0
  for (let i = 0; i < left.length; i++) n += left[i]
  const list = new Int32Array(n)
  for (let i = 0, k = 0; i < left.length; i++) if (left[i]) list[k++] = i
  onStep(0.05)
  const { value, nearest, several } =
    rank === null ? meanAround(data, width, height, list) : heightsAround(data, width, height, list, rank, surface)
  onStep(0.5)
  let reached = 0,
    mixed = 0
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(value[i])) continue
    data[list[i]] = value[i]
    list[reached] = list[i]
    nearest[reached] = nearest[i]
    if (several) several[reached] = several[i]
    mixed += several?.[i] ?? 0
    reached++
  }
  if (stats) stats.several += mixed
  const found = list.subarray(0, reached)
  if (mixed) {
    const cells = new Int32Array(mixed)
    for (let i = 0, k = 0; i < reached; i++) if (several[i]) cells[k++] = found[i]
    medianCells(data, width, height, cells, T.fillMedianPasses, T.fillMedianRadius)
  }
  smooth(data, width, height, found, T.fillSmooth, surface, (share) => onStep(0.6 + 0.2 * share))
  let far = 0
  for (let i = 0; i < reached; i++) if (nearest[i] > T.farReach) far++
  const distant = new Int32Array(far)
  for (let i = 0, k = 0; i < reached; i++) if (nearest[i] > T.farReach) distant[k++] = found[i]
  smooth(data, width, height, distant, T.fillSmoothFar, surface, (share) => onStep(0.8 + 0.2 * share))
  return filled + reached
}

// The cells within `radius` of one of `src` (a square around it).
function beside(src, width, height, radius) {
  const rows = new Uint8Array(src.length),
    out = new Uint8Array(src.length)
  // Along rows, then columns: the last set cell passed, from either side.
  const sweep = (from, to, count, stride, step) => {
    for (let line = 0; line < count; line++) {
      let since = radius + 1
      for (let k = 0; k < stride; k++) {
        const i = line * step[0] + k * step[1]
        since = from[i] ? 0 : since + 1
        if (since <= radius) to[i] = 1
      }
      since = radius + 1
      for (let k = stride - 1; k >= 0; k--) {
        const i = line * step[0] + k * step[1]
        since = from[i] ? 0 : since + 1
        if (since <= radius) to[i] = 1
      }
    }
  }
  sweep(src, rows, height, width, [width, 1])
  sweep(rows, out, width, height, [1, width])
  return out
}

// Empty the small lone islands outside: parts of the grid's heights, joined across gaps of
// `radius` cells, with no cell in the area or the dense core (`target` 2) and far smaller
// than what lies in them (`inside` cells). → the measured cells emptied.
function dropIslands(data, measured, target, width, height, inside, radius) {
  const held = Uint8Array.from(data, (v) => (Number.isNaN(v) ? 0 : 1))
  let cut = 0
  eachComponent(beside(held, width, height, radius), width, height, (cells) => {
    let size = 0
    for (const k of cells) {
      if (!held[k]) continue
      if (target[k] !== 2) return
      size++
    }
    if (size >= T.areaPartShare * inside) return
    for (const k of cells) {
      if (!held[k]) continue
      data[k] = NaN
      if (measured[k]) cut++ // (a mark: 1, or the 255 of a support plane)
      measured[k] = 0
    }
  })
  return cut
}

/** Empty the cells of `data` that `fresh(i)` picks and that lie outside a Region at their
 *  heights. → how many. */
export function clipRegion(data, fresh, { width, gsd, originX, originY }, inRegion, toSfm) {
  let beyond = 0
  for (let i = 0; i < data.length; i++) {
    if (!fresh(i) || Number.isNaN(data[i])) continue
    const x = originX + ((i % width) + 0.5) * gsd,
      y = originY - (((i / width) | 0) + 0.5) * gsd
    if (inRegion(toSfm([x, y, data[i]]))) continue
    data[i] = NaN
    beyond++
  }
  return beyond
}

/**
 * Give a DEM plane its surveyed area: every gap inside it is filled. `measured` marks the
 * cells that hold a height of their own points. Outside the area and the dense core only
 * small lone islands are emptied; `keep`: nothing is. The gaps within `speckle` cells of a
 * height are filled first: the empty cells of a sparsely sampled surface would else join
 * into one gap over the whole site, roofs and all, and take one level. (That holds down to
 * about a measured cell in ten; sparser, the eight directions miss a roof's own points and
 * it sinks towards the ground.) Writes into `data` and `measured`; `onProgress(share)`
 * hears how far the fill has come.
 * → { filled, between (of them, between surfaces), cut (measured cells emptied) }
 */
export function completeSurface(
  data,
  measured,
  grid,
  area,
  { inRegion = null, toSfm = null, keep = false, speckle = 2, onProgress = () => {} } = {},
) {
  const { width, height, gsd, originX, originY } = grid
  // 1: a cell to fill; 2: a height outside the area and the dense core.
  const target = new Uint8Array(width * height)
  let outside = 0,
    inside = 0,
    gaps = 0
  for (let row = 0; row < height; row++) {
    const y = originY - (row + 0.5) * gsd
    for (let col = 0; col < width; col++) {
      const i = row * width + col
      const x = originX + (col + 0.5) * gsd
      if (Number.isNaN(data[i])) gaps += target[i] = area.covers(x, y) ? 1 : 0
      else if (!keep && !area.holds(x, y) && !area.covers(x, y)) {
        target[i] = 2
        outside++
      } else inside++
    }
  }
  const radius = Math.max(1, speckle)
  const cut = outside ? dropIslands(data, measured, target, width, height, inside, radius) : 0
  for (let i = 0; i < target.length; i++) if (target[i] === 2) target[i] = 0
  // A gap of a surface seen from above is mostly ground, water or a lower crown that the
  // taller ones around it hid: it takes a low height of those around it, not their mean,
  // which would raise it towards the crowns in a steep, smeared slope.
  const stats = { several: 0 }
  const fill = { step: T.levelStepCells * gsd, rank: T.fillRank, surface: T.stepCells * gsd, stats }
  const small = beside(
    Uint8Array.from(data, (v) => (Number.isNaN(v) ? 0 : 1)),
    width,
    height,
    radius,
  )
  for (let i = 0; i < small.length; i++) small[i] &= target[i]
  let first = 0
  for (let i = 0; i < small.length; i++) first += small[i]
  const share = gaps ? first / gaps : 1
  let filled = fillGaps(data, small, width, height, {
    ...fill,
    levelCells: Infinity,
    onStep: (s) => onProgress(share * s),
  })
  for (let i = 0; i < small.length; i++) small[i] = target[i] && Number.isNaN(data[i]) ? 1 : 0
  filled += fillGaps(data, small, width, height, { ...fill, onStep: (s) => onProgress(share + (1 - share) * s) })
  // A Region bounds the area as it bounds the points, at the heights the fill gave.
  const beyond = inRegion && toSfm ? clipRegion(data, (i) => target[i], grid, inRegion, toSfm) : 0
  return { filled: filled - beyond, between: stats.several, cut }
}
