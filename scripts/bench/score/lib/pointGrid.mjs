// Points kept by the square of the ground they stand on, and the distance from a place to the
// surface they sample. A plan grid and no tree: a survey is wide and flat, and most questions
// about it are "what is within a metre sideways".

import { eigenSym3 } from '../../../../src/core/products/cloudNormals.js'

/**
 * A number in [0, 2³²) drawn from where a point is, to the millimetre, and from nothing else:
 * what chooses by it chooses at random and the same points whatever order they come in.
 */
export function placeHash(x, y, z) {
  let h = 0x9e3779b9
  for (let a = 0; a < 3; a++) {
    h = Math.imul(h ^ Math.round(1000 * (a === 0 ? x : a === 1 ? y : z)), 0xcc9e2d51)
    h = Math.imul(h ^ (h >>> 15), 0x1b873593)
    h ^= h >>> 13
  }
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

// Puts the points of each cell in the order of their hashes, those of one hash by their
// coordinates and `extra` values: one order for one set of points, whatever order they came in.
function orderCells(pos, start, extra) {
  let keys = new Float64Array(1024)
  for (let k = 0; k + 1 < start.length; k++) {
    const from = start[k],
      n = start[k + 1] - from
    if (n < 2) continue
    if (n > keys.length) keys = new Float64Array(2 * n)
    // A hash and the point's number in one exact float64: past 2 million points, the hash gives
    // up its last bits for the number.
    const INDEX = Math.max(2 ** 21, 2 ** Math.ceil(Math.log2(n)))
    const coarse = INDEX / 2 ** 21
    for (let i = 0, p = 3 * from; i < n; i++, p += 3)
      keys[i] = Math.floor(placeHash(pos[p], pos[p + 1], pos[p + 2]) / coarse) * INDEX + i
    const order = keys.subarray(0, n).sort()
    const was = pos.slice(3 * from, 3 * (from + n))
    const wasExtra = extra.map((a) => a.slice(from, from + n))
    const hashOf = (key) => Math.floor(key / INDEX)
    const byValue = (a, b) => {
      const i = a % INDEX,
        j = b % INDEX
      for (let c = 0; c < 3; c++) if (was[3 * i + c] !== was[3 * j + c]) return was[3 * i + c] - was[3 * j + c]
      for (const e of wasExtra) if (e[i] !== e[j]) return e[i] - e[j]
      return 0
    }
    for (let i = 0, end; i < n; i = end) {
      for (end = i + 1; end < n && hashOf(order[end]) === hashOf(order[i]); end++);
      if (end - i > 1) order.subarray(i, end).sort(byValue)
    }
    for (let i = 0; i < n; i++) {
      const j = order[i] % INDEX
      for (let c = 0; c < 3; c++) pos[3 * (from + i) + c] = was[3 * j + c]
      for (let e = 0; e < extra.length; e++) extra[e][from + i] = wasExtra[e][j]
    }
  }
}

/**
 * About `most` of packed points (all when there are no more), chosen by place alone and in an
 * order that is theirs alone, for a question whose answer may hang on the one before.
 */
export function somePoints(pos, most) {
  const count = pos.length / 3
  const limit = (most / count) * 2 ** 32
  const out = []
  for (let i = 0; i < pos.length; i += 3)
    if (placeHash(pos[i], pos[i + 1], pos[i + 2]) < limit) out.push(pos[i], pos[i + 1], pos[i + 2])
  const some = Float64Array.from(out)
  orderCells(some, [0, some.length / 3], [])
  return some
}

/**
 * `pos` (packed xyz) reordered by grid cell of side `cell`, row after row, and inside a cell
 * in an order that is random and yet that of the points alone: a product's file may hold the
 * points of its first photo first, so what takes the first or every n-th of a cell would
 * judge one program by its best points and another by its worst. `extra` arrays, one value a
 * point, are reordered with it. A point with a number that is not one is refused.
 * → { cell, x0, y0, nx, ny, count, pos: Float32Array, start: Uint32Array (nx·ny + 1), extra }
 */
export function buildGrid(pos, cell, extra = []) {
  const count = pos.length / 3
  if (!count) throw new Error('no points to index')
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity
  for (let i = 0; i < pos.length; i += 3) {
    if (!Number.isFinite(pos[i] + pos[i + 1] + pos[i + 2])) throw new Error('a point is not a number')
    if (pos[i] < minX) minX = pos[i]
    if (pos[i] > maxX) maxX = pos[i]
    if (pos[i + 1] < minY) minY = pos[i + 1]
    if (pos[i + 1] > maxY) maxY = pos[i + 1]
  }
  const x0 = Math.floor(minX / cell) * cell,
    y0 = Math.floor(minY / cell) * cell
  const nx = Math.floor((maxX - x0) / cell) + 1,
    ny = Math.floor((maxY - y0) / cell) + 1
  if (!(nx * ny < 2 ** 28))
    throw new Error(`the points span ${nx} × ${ny} cells of ${cell} m: a point is far from the survey`)
  const cells = new Int32Array(count)
  const start = new Uint32Array(nx * ny + 1)
  for (let i = 0; i < count; i++) {
    const k = Math.floor((pos[3 * i + 1] - y0) / cell) * nx + Math.floor((pos[3 * i] - x0) / cell)
    cells[i] = k
    start[k + 1]++
  }
  for (let k = 0; k < nx * ny; k++) start[k + 1] += start[k]
  const next = start.slice(0, nx * ny)
  const out = new Float32Array(3 * count)
  const moved = extra.map((a) => new a.constructor(count))
  for (let i = 0; i < count; i++) {
    const j = next[cells[i]]++
    out[3 * j] = pos[3 * i]
    out[3 * j + 1] = pos[3 * i + 1]
    out[3 * j + 2] = pos[3 * i + 2]
    for (let e = 0; e < extra.length; e++) moved[e][j] = extra[e][i]
  }
  orderCells(out, start, moved)
  return { cell, x0, y0, nx, ny, count, pos: out, start, extra: moved }
}

/** The cell of a place, or −1 outside the grid. */
export function cellAt(grid, x, y) {
  const c = Math.floor((x - grid.x0) / grid.cell),
    r = Math.floor((y - grid.y0) / grid.cell)
  return c < 0 || r < 0 || c >= grid.nx || r >= grid.ny ? -1 : r * grid.nx + c
}

/**
 * Visits every point within `radius` sideways of (x, y), until `visit(j)` returns true.
 * → whether one did.
 */
export function forNear(grid, x, y, radius, visit) {
  const { cell, x0, y0, nx, ny, pos, start } = grid
  const c0 = Math.max(0, Math.floor((x - radius - x0) / cell)),
    c1 = Math.min(nx - 1, Math.floor((x + radius - x0) / cell)),
    r0 = Math.max(0, Math.floor((y - radius - y0) / cell)),
    r1 = Math.min(ny - 1, Math.floor((y + radius - y0) / cell))
  const r2 = radius * radius
  for (let r = r0; r <= r1; r++) {
    if (c0 > c1) break
    for (let j = start[r * nx + c0], end = start[r * nx + c1 + 1]; j < end; j++) {
      const dx = pos[3 * j] - x,
        dy = pos[3 * j + 1] - y
      if (dx * dx + dy * dy <= r2 && visit(j)) return true
    }
  }
  return false
}

/** Whether a point of `grid` lies within `reach` of a place, in space. */
export function hasWithin(grid, x, y, z, reach) {
  const { pos } = grid
  return forNear(
    grid,
    x,
    y,
    reach,
    (j) => (pos[3 * j] - x) ** 2 + (pos[3 * j + 1] - y) ** 2 + (pos[3 * j + 2] - z) ** 2 <= reach * reach,
  )
}

// The surface distance: how far sideways it looks for points, how few make a plane, and how
// uneven they may be and still be one (the RMS about the plane, metres).
export const SURFACE = { reach: [0.15, 0.3, 0.6, 1], patch: [0.35, 0.7, 1.2], enough: 6, most: 64, planarRms: 0.05 }

/** The least-squares plane of the points `list` of `pos`: centre, unit normal up, RMS. */
export function planeOf(pos, list, n = list.length) {
  let mx = 0,
    my = 0,
    mz = 0
  for (let i = 0; i < n; i++) {
    const j = 3 * list[i]
    mx += pos[j]
    my += pos[j + 1]
    mz += pos[j + 2]
  }
  mx /= n
  my /= n
  mz /= n
  let xx = 0,
    xy = 0,
    xz = 0,
    yy = 0,
    yz = 0,
    zz = 0
  for (let i = 0; i < n; i++) {
    const j = 3 * list[i]
    const x = pos[j] - mx,
      y = pos[j + 1] - my,
      z = pos[j + 2] - mz
    xx += x * x
    xy += x * y
    xz += x * z
    yy += y * y
    yz += y * z
    zz += z * z
  }
  const e = eigenSym3(xx / n, xy / n, xz / n, yy / n, yz / n, zz / n, eigen)
  const up = e[5] < 0 ? -1 : 1
  return { x: mx, y: my, z: mz, nx: up * e[3], ny: up * e[4], nz: up * e[5], rms: Math.sqrt(Math.max(0, e[0])) }
}
const eigen = new Float64Array(12)

/**
 * The signed distance of a place from the surface the points of `grid` sample, positive above
 * it: to the plane of the points around the nearest one where those are a plane, so that a
 * place between two points of a smooth surface is on it whatever their spacing, else to the
 * nearest point. Null where no point is within a metre sideways.
 * → { d, plane: the plane it was measured to, or null }
 */
export function createSurface(grid) {
  const { pos } = grid
  let near = new Int32Array(1024)
  let n = 0
  const push = (j) => {
    if (n === near.length) {
      const wider = new Int32Array(2 * n)
      wider.set(near)
      near = wider
    }
    near[n++] = j
  }
  const gather = (x, y, radius, keep) => {
    n = 0
    forNear(grid, x, y, radius, (j) => {
      if (!keep || keep(j)) push(j)
    })
  }
  const nearest = (x, y, z) => {
    let best = Infinity,
      at = -1
    for (let i = 0; i < n; i++) {
      const j = 3 * near[i]
      const d2 = (pos[j] - x) ** 2 + (pos[j + 1] - y) ** 2 + (pos[j + 2] - z) ** 2
      if (d2 < best) {
        best = d2
        at = j
      }
    }
    return { at, best }
  }
  return function distance(x, y, z) {
    let radius
    for (radius of SURFACE.reach) {
      gather(x, y, radius)
      if (n >= SURFACE.enough) break
    }
    if (!n) return null
    let { at, best } = nearest(x, y, z)
    // A point may be nearer in space and yet further sideways than looked: look that far.
    const widest = SURFACE.reach.at(-1)
    if (best > radius * radius && radius < widest) {
      gather(x, y, Math.min(widest, Math.sqrt(best)))
      ;({ at, best } = nearest(x, y, z))
    }
    const px = pos[at],
      py = pos[at + 1],
      pz = pos[at + 2]
    let patch
    for (patch of SURFACE.patch) {
      gather(
        px,
        py,
        patch,
        (j) => (pos[3 * j] - px) ** 2 + (pos[3 * j + 1] - py) ** 2 + (pos[3 * j + 2] - pz) ** 2 <= patch * patch,
      )
      if (n >= SURFACE.enough) break
    }
    if (n >= SURFACE.enough) {
      // An even part of the patch is as good a plane, and much quicker where points are dense.
      const stride = Math.ceil(n / SURFACE.most)
      if (stride > 1) {
        let m = 0
        for (let i = 0; i < n; i += stride) near[m++] = near[i]
        n = m
      }
      const plane = planeOf(pos, near, n)
      if (plane.rms <= SURFACE.planarRms) {
        const d = plane.nx * (x - plane.x) + plane.ny * (y - plane.y) + plane.nz * (z - plane.z)
        // The plane is that of a patch: a foot that lies beyond it (past a roof's edge) is on
        // no surface the points show.
        const fx = x - d * plane.nx,
          fy = y - d * plane.ny,
          fz = z - d * plane.nz
        if ((fx - px) ** 2 + (fy - py) ** 2 + (fz - pz) ** 2 <= patch * patch) return { d, plane }
      }
    }
    return { d: z < pz ? -Math.sqrt(best) : Math.sqrt(best), plane: null }
  }
}

/** The highest point of each cell, NaN where the cell has none. */
export function cellTops(grid) {
  const { pos, start } = grid
  const top = new Float32Array(grid.nx * grid.ny).fill(NaN)
  for (let k = 0; k < top.length; k++)
    for (let j = start[k]; j < start[k + 1]; j++) if (!(top[k] >= pos[3 * j + 2])) top[k] = pos[3 * j + 2]
  return top
}
