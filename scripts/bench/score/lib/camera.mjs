// The camera of a photo in the frame of a run's products: where it sees a point of the
// ground, whether the DEM hides it, and which small motion of it explains the matches.

import { applySimilarity } from '../../../../src/core/products/georef.js'
import { distortPixel, undistortPixel } from '../../../../src/core/sfm/distortion.js'
import { leastSquares } from './geometry.mjs'
import { resample } from './raster.mjs'
import { summary } from './stats.mjs'

// A cell is hidden when the DEM rises above its line of sight by more than this many cells:
// less is the roughness of the surface it lies on.
const HIDDEN_BY = 2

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
  const pixel = ([x, y, z]) => {
    if (!(z > 0) || Math.hypot(x, y) > 1.05 * reach * z) return null
    const q = distortPixel(lens.fx * (x / z) + lens.cx, lens.fy * (y / z) + lens.cy, lens, lens)
    return [q.x, q.y]
  }
  return { inCamera, pixel, project: (p) => pixel(inCamera(p)), centre: frame.toCrs(applySimilarity(sim, camera.C)) }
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
 * The DEM on the grid over what the camera sees and the way up to it, and whether it hides a
 * cell: whether, along the line of sight from the cell to the camera, it rises above it.
 */
export async function sightOver(dem, grid, cells, centre) {
  const eye = [(centre[0] - grid.x0) / grid.dx - 0.5, (grid.y0 - centre[1]) / grid.dy - 0.5]
  const clip = (v, most) => Math.max(0, Math.min(most, v))
  const right = Math.ceil((dem.x0 + dem.width * dem.dx - grid.x0) / grid.dx),
    bottom = Math.ceil((grid.y0 - dem.y0 + dem.height * dem.dy) / grid.dy)
  const c0 = clip(Math.floor(Math.min(cells.c0, eye[0])), right),
    c1 = clip(Math.ceil(Math.max(cells.c1, eye[0] + 1)), right),
    r0 = clip(Math.floor(Math.min(cells.r0, eye[1])), bottom),
    r1 = clip(Math.ceil(Math.max(cells.r1, eye[1] + 1)), bottom)
  const w = c1 - c0,
    h = r1 - r0
  const z = w > 0 && h > 0 ? await resample(dem, grid, c0, r0, w, h, { channel: 0, kind: 'bilinear' }) : []
  let top = -Infinity
  for (const v of z) if (v > top) top = v
  const at = (col, row) => (col < c0 || row < r0 || col >= c1 || row >= r1 ? NaN : z[(row - r0) * w + col - c0])
  return {
    height: at,
    hidden(col, row, height) {
      const away = Math.hypot(eye[0] - col, eye[1] - row)
      const [dc, dr, up] = [(eye[0] - col) / away, (eye[1] - row) / away, (centre[2] - height) / away]
      for (let s = 1; s < away; s++) {
        const line = height + s * up + HIDDEN_BY * grid.dx
        if (line > top) return false
        if (at(Math.round(col + s * dc), Math.round(row + s * dr)) > line) return true
      }
      return false
    },
  }
}
