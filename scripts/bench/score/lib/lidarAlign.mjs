// What a product is off by as a whole, found against the smooth parts of a scanned surface and
// taken out before the surface is judged: a shift, a rotation, a scale and a bend (a height
// error that grows with the square of the distance from the centre). The terms describe the
// product's error: a point of the truth q lies in the product at
//   centre + (1 + scale) · R · (q − centre) + shift + [0, 0, bend(q)],
//   bend(q) = (xx·x² + xy·x·y + yy·y²) / radius², x and y from the centre.

import { solveLinear } from '../../../../src/core/linearSolve.js'
import { bestShift } from '../lidar.mjs'
import { CLASS } from './lidarSurface.mjs'
import { cellAt, createSurface } from './pointGrid.mjs'
import { leastSquares } from './geometry.mjs'

export const NONE = { shift: [0, 0, 0], rotation: [0, 0, 0], scale: 0, bend: [0, 0, 0] }

// The rotation matrix of a rotation vector (radians).
function rotationOf([x, y, z]) {
  const a = Math.hypot(x, y, z)
  if (!a)
    return [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ]
  const [i, j, k] = [x / a, y / a, z / a],
    s = Math.sin(a),
    c = Math.cos(a),
    v = 1 - c
  return [
    [c + i * i * v, i * j * v - k * s, i * k * v + j * s],
    [j * i * v + k * s, c + j * j * v, j * k * v - i * s],
    [k * i * v - j * s, k * j * v + i * s, c + k * k * v],
  ]
}

/**
 * The maps of an error: `forward` from the truth to the product, `inverse` back. Both write
 * [x, y, z] into `out` and return it.
 */
export function errorModel({ shift, rotation, scale, bend }, { centre, radius }) {
  const R = rotationOf(rotation)
  const k = 1 + scale
  const bendAt = (x, y) => (bend[0] * x * x + bend[1] * x * y + bend[2] * y * y) / (radius * radius)
  const forward = (x, y, z, out = [0, 0, 0]) => {
    const a = x - centre[0],
      b = y - centre[1],
      c = z - centre[2]
    for (let i = 0; i < 3; i++) out[i] = centre[i] + k * (R[i][0] * a + R[i][1] * b + R[i][2] * c) + shift[i]
    out[2] += bendAt(a, b)
    return out
  }
  const inverse = (x, y, z, out = [0, 0, 0]) => {
    const a = x - centre[0] - shift[0],
      b = y - centre[1] - shift[1]
    let c = z - centre[2] - shift[2]
    // The bend is that of the true place, which is the answer: from the product's place
    // first, then from the answer of that.
    let bent = bendAt(x - centre[0], y - centre[1])
    for (let it = 0; it < 2; it++) {
      const w = c - bent
      for (let i = 0; i < 3; i++) out[i] = centre[i] + (R[0][i] * a + R[1][i] * b + R[2][i] * w) / k
      bent = bendAt(out[0] - centre[0], out[1] - centre[1])
    }
    return out
  }
  return { forward, inverse }
}

// The terms as one vector: shift 3, rotation 3, scale 1, bend 3.
const toVector = (e) => [...e.shift, ...e.rotation, e.scale, ...e.bend]
const fromVector = (v) => ({ shift: v.slice(0, 3), rotation: v.slice(3, 6), scale: v[6], bend: v.slice(7, 10) })

const medianOf = (values) => Float64Array.from(values).sort()[values.length >> 1]

const TILE = 50
const TILE_POINTS = 600

// The shift of each tile of the product against the scan, after one shift for all of it: what
// a scale or a rotation of several metres at the edges shows as, which no search from the
// nearest point would find. → [{ x, y, z, error: [dx, dy, dz] }], about the centre
function tileErrors(surface, points, { centre }) {
  const { grid, cls, top } = surface
  const sample = (x, y) => {
    const k = cellAt(grid, x, y)
    return k < 0 || cls[k] === CLASS.vegetation ? NaN : top[k]
  }
  const list = []
  for (let i = 0; i < points.length; i += 3) list.push([points[i], points[i + 1], points[i + 2]])
  const some = (all, most) => all.filter((_, i) => i % Math.ceil(all.length / most) === 0)
  const whole = bestShift(sample, some(list, 3000))
  if (!Number.isFinite(whole.cost)) throw new Error('the product and the scan do not overlap within 12 m')
  const tiles = new Map()
  for (const p of list) {
    const key = `${Math.floor(p[0] / TILE)} ${Math.floor(p[1] / TILE)}`
    if (!tiles.has(key)) tiles.set(key, [])
    tiles.get(key).push(p)
  }
  const out = []
  for (const all of tiles.values()) {
    if (all.length < 200) continue
    const pts = some(all, TILE_POINTS).map(([x, y, z]) => [x + whole.dx, y + whole.dy, z])
    const { dx, dy, cost } = bestShift(sample, pts, { range: 6 })
    if (!Number.isFinite(cost)) continue
    const dz = []
    for (const [x, y, z] of pts) {
      const ref = sample(x + dx, y + dy)
      if (Number.isFinite(ref)) dz.push(z - ref)
    }
    const mean = [0, 1, 2].map((k) => all.reduce((s, p) => s + p[k], 0) / all.length - centre[k])
    out.push({ x: mean[0], y: mean[1], z: mean[2], error: [-(whole.dx + dx), -(whole.dy + dy), medianOf(dz)] })
  }
  return out
}

// The horizontal shift, yaw and scale that best give the tiles' shifts, tiles far off the
// rest weighing nothing, and their middle height. What tilts or bends is small beside the
// reach of the step after, and a few tiles would not tell it from the height.
function fitTiles(tiles) {
  if (!tiles.length) return NONE
  const tz = medianOf(tiles.map((t) => t.error[2]))
  // Too few to say more than how far they are off.
  if (tiles.length < 4)
    return { ...NONE, shift: [medianOf(tiles.map((t) => t.error[0])), medianOf(tiles.map((t) => t.error[1])), tz] }
  const rows = [],
    values = []
  for (const { x, y, error } of tiles) {
    // [tx, ty, yaw, scale] for each horizontal axis of the error.
    rows.push([1, 0, -y, x], [0, 1, x, y])
    values.push(error[0], error[1])
  }
  let keep = rows.map(() => true),
    terms = null
  for (let it = 0; it < 8; it++) {
    const at = rows.map((_, i) => i).filter((i) => keep[i])
    terms = leastSquares(
      at.map((i) => rows[i]),
      at.map((i) => values[i]),
    )
    if (!terms) return NONE
    const residual = rows.map((row, i) => Math.abs(values[i] - row.reduce((s, v, k) => s + v * terms[k], 0)))
    const limit = Math.max(3 * 1.4826 * medianOf(residual), 0.1)
    keep = residual.map((v) => v <= limit)
  }
  const [tx, ty, yaw, scale] = terms
  return { ...NONE, shift: [tx, ty, tz], rotation: [0, 0, yaw], scale }
}

// How far a point may be from the scan to count, step by step (metres).
const CAPS = [1.5, 0.8, 0.4, 0.25]
const ITERATIONS = 40

/**
 * The error of `points` (packed xyz about the surface's origin, spread over its area)
 * against the flat and raised cells of `surface` inside the scored area (`masked(x, y)`):
 * tile shifts first, then point to plane.
 * → the terms, with `matched` (points on a plane at the end), `residualNmad` and `iterations`
 */
export function alignToSurface(surface, points, frame, { masked = () => true, log = () => {} } = {}) {
  const { grid, cls } = surface
  const distance = createSurface(grid)
  const tiles = tileErrors(
    surface,
    points.filter((_, i) => masked(points[i - (i % 3)], points[i - (i % 3) + 1])),
    frame,
  )
  let terms = toVector(fitTiles(tiles))
  log(`alignment: ${tiles.length} tiles`)
  const { centre, radius } = frame
  const r2 = radius * radius
  let matched = 0,
    nmad = NaN,
    iterations = 0
  const q = [0, 0, 0]
  for (; iterations < ITERATIONS; iterations++) {
    const { inverse } = errorModel(fromVector(terms), frame)
    const rows = [],
      values = []
    const cap = CAPS[Math.min(CAPS.length - 1, iterations >> 1)]
    for (let i = 0; i < points.length; i += 3) {
      inverse(points[i], points[i + 1], points[i + 2], q)
      const k = cellAt(grid, q[0], q[1])
      if (k < 0 || (cls[k] !== CLASS.flat && cls[k] !== CLASS.raised) || !masked(q[0], q[1])) continue
      const hit = distance(q[0], q[1], q[2])
      if (!hit?.plane || Math.abs(hit.d) > cap) continue
      const { nx, ny, nz } = hit.plane
      const x = q[0] - centre[0],
        y = q[1] - centre[1],
        z = q[2] - centre[2]
      rows.push([
        nx,
        ny,
        nz,
        y * nz - z * ny,
        z * nx - x * nz,
        x * ny - y * nx,
        nx * x + ny * y + nz * z,
        (nz * x * x) / r2,
        (nz * x * y) / r2,
        (nz * y * y) / r2,
      ])
      values.push(hit.d)
    }
    matched = rows.length
    if (matched < 50) throw new Error(`alignment: only ${matched} points lie on a plane of the scan`)
    const middle = medianOf(values)
    nmad = 1.4826 * medianOf(values.map((v) => Math.abs(v - middle)))
    const limit = Math.max(3 * nmad, 0.03)
    const n = 10
    const A = Array.from({ length: n }, () => new Array(n).fill(0)),
      b = new Array(n).fill(0)
    rows.forEach((row, at) => {
      const u = values[at] / limit
      if (Math.abs(u) >= 1) return
      const w = (1 - u * u) ** 2
      for (let i = 0; i < n; i++) {
        b[i] += w * row[i] * values[at]
        for (let j = 0; j < n; j++) A[i][j] += w * row[i] * row[j]
      }
    })
    // A term that the surface says nothing of (a shift over flat ground) stays where it is.
    for (let i = 0; i < n; i++) A[i][i] += 1e-7 * matched * (i < 3 ? 1 : 100)
    const step = solveLinear(A, b)
    if (!step) throw new Error('alignment: the surface does not fix the terms')
    terms = terms.map((v, i) => v + step[i])
    // Metres that the step moves a point at the radius.
    const moved = Math.hypot(...step.slice(0, 3), ...step.slice(3, 7).map((v) => v * radius), ...step.slice(7))
    if (moved < 3e-4 && iterations >= 2 * CAPS.length) break
  }
  return { ...fromVector(terms), matched, residualNmad: nmad, iterations }
}
