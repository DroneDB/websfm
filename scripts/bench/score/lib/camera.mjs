// The camera of a photo in the frame of a run's products: where it sees a point of the
// ground, whether the DEM hides it, and which small motion of it explains the matches.

import { applySimilarity } from '../../../../src/core/products/georef.js'
import { distortPixel, undistortPixel } from '../../../../src/core/sfm/distortion.js'
import { projectRollingShutter, readoutFraction } from '../../../../src/core/sfm/geometry.js'
import { leastSquares } from './geometry.mjs'
import { resample, sampleAt } from './raster.mjs'
import { summary } from './stats.mjs'

// A cell is hidden when the DEM rises above its line of sight by more than this part of a
// cell: less is the roughness of the surface it lies on.
const HIDDEN_BY = 0.5
// Beside a step the DEM does not say on which side of the edge a cell lies. Such a cell is left
// out when the view angle turns the step into more than this part of a cell on the ground.
const STEP_SHIFT = 0.5
// The side of the squares of cells whose greatest height lets the line of sight skip ahead.
const TILE = 16

/**
 * The photo's pixel of a point of the camera frame, through the lens and, when the shutter
 * rolls, from where the camera was when it read that row (the app's own model). Or null.
 */
export function photoPixel(lens, [x, y, z]) {
  const through = (a, b, c) => {
    if (!(c > 0)) return null
    const q = distortPixel(lens.fx * (a / c) + lens.cx, lens.fy * (b / c) + lens.cy, lens, lens)
    return { u: q.x, v: q.y }
  }
  const first = through(x, y, z)
  const p = first && lens.shutter ? projectRollingShutter(lens.shutter, x, y, z, first, through) : first
  return p && [p.u, p.v]
}

/** The other way: the point of the camera frame at depth z that the photo shows at (u, v). */
export function pointAt(lens, u, v, z) {
  const p = undistortPixel(u, v, lens, lens)
  const k = shutterTime(lens, [u, v])
  const w = lens.shutter?.v ?? [0, 0, 0]
  const along = z - k * w[2]
  return [((p.x - lens.cx) / lens.fx) * along + k * w[0], ((p.y - lens.cy) / lens.fy) * along + k * w[1], z]
}

// Neighbours whose depths differ by more than this share are two surfaces: no value between
// them is interpolated.
const SAME_SURFACE = 0.02

/**
 * A depth plane at a place between pixels: 1/z read bilinearly (a plane is linear in it)
 * where the four pixels are one surface, else the nearest pixel's. 0 outside and where
 * there is no depth.
 */
export function depthAt(plane, width, height, u, v) {
  if (!(u >= -0.5 && v >= -0.5 && u <= width - 0.5 && v <= height - 0.5)) return 0
  const x = Math.min(width - 2, Math.max(0, Math.floor(u))),
    y = Math.min(height - 2, Math.max(0, Math.floor(v)))
  const i = y * width + x
  const a = plane[i],
    b = plane[i + 1],
    c = plane[i + width],
    d = plane[i + width + 1]
  const low = Math.min(a, b, c, d),
    high = Math.max(a, b, c, d)
  const fx = u - x,
    fy = v - y
  if (low > 0 && high - low <= SAME_SURFACE * low && fx >= 0 && fy >= 0 && fx <= 1 && fy <= 1)
    return 1 / (((1 - fx) / a + fx / b) * (1 - fy) + ((1 - fx) / c + fx / d) * fy)
  const col = Math.round(Math.min(width - 1, Math.max(0, u))),
    row = Math.round(Math.min(height - 1, Math.max(0, v)))
  const nearest = plane[row * width + col]
  return nearest > 0 ? nearest : 0
}

/** When a pixel was read, in seconds from the middle of the readout; 0 without a rolling shutter. */
const shutterTime = ({ shutter }, [u, v]) => (shutter ? shutter.tau * readoutFraction(shutter, u, v) : 0)

// The reference camera in the run's frame: a point of the CRS of the products to its pixel.
export function cameraOfReference(camera, lens, sim, frame) {
  // The lens polynomial folds back far outside the frame: no point past the corners.
  let reach = 0
  for (const u of [0, lens.width / 2, lens.width - 1])
    for (const v of [0, lens.height / 2, lens.height - 1]) {
      const p = undistortPixel(u, v, lens, lens)
      reach = Math.max(reach, Math.hypot((p.x - lens.cx) / lens.fx, (p.y - lens.cy) / lens.fy))
    }
  const inCamera = (crsPoint) => {
    const p = frame.toModel(crsPoint)
    const d = [0, 1, 2].map((i) => (p[i] - sim.t[i]) / sim.scale)
    const r = [0, 1, 2].map((i) => sim.R[0][i] * d[0] + sim.R[1][i] * d[1] + sim.R[2][i] * d[2])
    return [0, 1, 2].map((i) => camera.R[i][0] * r[0] + camera.R[i][1] * r[1] + camera.R[i][2] * r[2] + camera.t[i])
  }
  const pixel = (p) => (Math.hypot(p[0], p[1]) > 1.05 * reach * p[2] ? null : photoPixel(lens, p))
  const place = (C) => frame.toCrs(applySimilarity(sim, C))
  const centre = place(camera.C)
  // Where the camera is a second later, in the CRS.
  const later = lens.shutter ? place(camera.C.map((c, i) => c + camera.rs.v[i])) : centre
  return {
    inCamera,
    pixel,
    project: (p) => pixel(inCamera(p)),
    centre,
    /** The camera's place when it read this pixel of the photo. */
    eyeAt: (p) => {
      const k = shutterTime(lens, p)
      return k ? centre.map((c, i) => c + k * (later[i] - c)) : centre
    },
  }
}

export const inFrame = (p, photo) => p && p[0] >= 0 && p[1] >= 0 && p[0] <= photo.width - 1 && p[1] <= photo.height - 1

// Rodrigues: the rotation of the vector w.
function rotation(w) {
  const a = Math.hypot(...w)
  const [x, y, z] = a ? w.map((v) => v / a) : [0, 0, 0]
  const s = Math.sin(a),
    c = 1 - Math.cos(a)
  return [
    [1 - c * (y * y + z * z), c * x * y - s * z, c * x * z + s * y],
    [c * x * y + s * z, 1 - c * (x * x + z * z), c * y * z - s * x],
    [c * x * z - s * y, c * y * z + s * x, 1 - c * (x * x + y * y)],
  ]
}

// The pose that best explains the matches (Huber-weighted Gauss-Newton), as a small motion
// of the camera: what it leaves of each match, in cells.
export function refinePose(camera, matches) {
  if (matches.length < 6) return { available: false, reason: 'a pose needs 6 blocks' }
  const points = matches.map((m) => camera.inCamera(m.ground))
  const moved = (p, q) => {
    const R = rotation(q.slice(0, 3))
    return camera.pixel([0, 1, 2].map((i) => R[i][0] * p[0] + R[i][1] * p[1] + R[i][2] * p[2] + q[3 + i]))
  }
  const depth = summary(points.map((p) => p[2])).p50
  const steps = [1e-6, 1e-6, 1e-6, 1e-6 * depth, 1e-6 * depth, 1e-6 * depth]
  let q = [0, 0, 0, 0, 0, 0]
  for (let it = 0; it < 15; it++) {
    const rows = [],
      values = []
    for (let k = 0; k < matches.length; k++) {
      const at = moved(points[k], q)
      if (!at) return { available: false, reason: 'the fit left the frame of the camera' }
      const e = [matches[k].seen[0] - at[0], matches[k].seen[1] - at[1]]
      const weight = Math.sqrt(Math.min(1, 1 / Math.max(1e-12, Math.hypot(...e))))
      const J = steps.map((h, i) => {
        const near = moved(
          points[k],
          q.map((v, j) => (j === i ? v + h : v)),
        )
        return near ? [(near[0] - at[0]) / h, (near[1] - at[1]) / h] : [0, 0]
      })
      for (let a = 0; a < 2; a++) {
        rows.push(J.map((d) => d[a] * weight))
        values.push(e[a] * weight)
      }
    }
    const step = leastSquares(rows, values)
    if (!step) return { available: false, reason: 'the matches do not fix a pose' }
    q = q.map((v, i) => v + step[i])
    if (step.every((s, i) => Math.abs(s) < steps[i])) break
  }
  const left = matches.map((m, k) => {
    const at = moved(points[k], q)
    // Pixels back to cells through how the pixel moves with one cell east and south.
    const [a, c] = [m.east[0] - m.at[0], m.east[1] - m.at[1]],
      [b, d] = [m.south[0] - m.at[0], m.south[1] - m.at[1]]
    const det = a * d - b * c,
      ex = m.seen[0] - at[0],
      ey = m.seen[1] - at[1]
    return Math.hypot((d * ex - b * ey) / det, (a * ey - c * ex) / det)
  })
  const { p50, p95 } = summary(left)
  return { p50, p95, rotationDeg: (Math.hypot(...q.slice(0, 3)) * 180) / Math.PI }
}

/**
 * The DEM on the grid over what the camera sees and the way up to it, and what the camera can
 * say of a cell: `hidden`, the DEM rises above the line of sight to where the camera was
 * (`eye`, CRS); `besideStep`, a step next to it that the view angle turns into a shift.
 */
export async function sightOver(dem, grid, cells, centre) {
  const inGrid = (p) => [(p[0] - grid.x0) / grid.dx - 0.5, (grid.y0 - p[1]) / grid.dy - 0.5]
  const foot = inGrid(centre)
  const clip = (v, most) => Math.max(0, Math.min(most, v))
  const right = Math.ceil((dem.x0 + dem.width * dem.dx - grid.x0) / grid.dx),
    bottom = Math.ceil((grid.y0 - dem.y0 + dem.height * dem.dy) / grid.dy)
  const c0 = clip(Math.floor(Math.min(cells.c0, foot[0])), right),
    c1 = clip(Math.ceil(Math.max(cells.c1, foot[0] + 1)), right),
    r0 = clip(Math.floor(Math.min(cells.r0, foot[1])), bottom),
    r1 = clip(Math.ceil(Math.max(cells.r1, foot[1] + 1)), bottom)
  const w = Math.max(0, c1 - c0),
    h = Math.max(0, r1 - r0)
  const z = w && h ? await resample(dem, grid, c0, r0, w, h, { channel: 0, kind: 'bilinear' }) : []
  const at = (col, row) => (col < c0 || row < r0 || col >= c1 || row >= r1 ? NaN : z[(row - r0) * w + col - c0])

  // The greatest height of each square of cells, then of it with the squares around it: a
  // line above that can go one square ahead.
  const tw = Math.ceil(w / TILE),
    th = Math.ceil(h / TILE)
  const top = new Float32Array(tw * th).fill(-Infinity),
    around = new Float32Array(tw * th).fill(-Infinity)
  for (let i = 0; i < z.length; i++) {
    const t = Math.floor(i / w / TILE) * tw + Math.floor((i % w) / TILE)
    if (z[i] > top[t]) top[t] = z[i]
  }
  for (let r = 0; r < th; r++)
    for (let c = 0; c < tw; c++)
      for (let j = Math.max(0, r - 1); j <= Math.min(th - 1, r + 1); j++)
        for (let i = Math.max(0, c - 1); i <= Math.min(tw - 1, c + 1); i++)
          around[r * tw + c] = Math.max(around[r * tw + c], top[j * tw + i])

  return {
    height: at,
    besideStep(col, row, height, eye) {
      const to = inGrid(eye)
      const tan = (Math.hypot(to[0] - col, to[1] - row) * grid.dx) / (eye[2] - height)
      // What the height does beyond a slope: a slope alone is no step.
      let step = 0
      for (const [i, j] of [
        [1, 0],
        [0, 1],
        [1, 1],
        [1, -1],
      ]) {
        const bend = Math.abs(at(col + i, row + j) + at(col - i, row - j) - 2 * height)
        if (bend > step) step = bend
      }
      return step * tan > STEP_SHIFT * grid.dx
    },
    hidden(col, row, height, eye) {
      const to = inGrid(eye)
      const away = Math.hypot(to[0] - col, to[1] - row)
      const [dc, dr, up] = [(to[0] - col) / away, (to[1] - row) / away, (eye[2] - height) / away]
      for (let s = 0.5; s < away;) {
        const x = col + s * dc - c0,
          y = row + s * dr - r0
        // Past the edge of the DEM on the way to a camera outside it.
        if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return false
        const line = height + s * up + HIDDEN_BY * grid.dx
        const xi = Math.floor(x),
          yi = Math.floor(y)
        if (line > around[Math.floor(yi / TILE) * tw + Math.floor(xi / TILE)]) {
          s += TILE
          continue
        }
        if (sampleAt(z, w, h, x, y) > line) return true
        s += 0.5
      }
      return false
    },
  }
}
