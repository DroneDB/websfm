// The slits of a tiled mesh. Two tiles solve the surface along their seam apart, and where it
// passes close to a lattice point they can disagree about which edges of a cell it crosses:
// stitched, that leaves small openings along the seam. This closes them.
//
// A seam is a border between tiles: each strip of the grid is cut where its own samples say,
// so a tile's border ends where the tile does. An opening is a boundary loop next to a seam
// and no wider than `maxLeaves`; a wider one is the surface's own border or a hole the trim
// left, and stays. With hole filling off, only a loop whose every corner is at a seam is
// closed, as the tiles' disagreement leaves it: any other is a hole the trim made. Each is triangulated by the
// minimum-weight triangulation of Liepa, "Filling Holes in Meshes" (SGP 2003): first the
// smallest largest angle to the neighbouring triangles, then the smallest area. It adds no
// vertex, never an edge the mesh already has, and a loop it could only close by folding stays
// open. The triangles it adds face the way the surface around them does.

import { createCellIndex } from './cellIndex.js'

// A corner this many leaves from a seam is at it: the triangles of a cut reach so far.
const SEAM_CELLS = 2
// Loops of more edges than this are left: a triangulation costs their cube.
const MAX_LOOP_EDGES = 200
// The cosine of the sharpest fold a filled loop may make with the surface (150 degrees).
const FOLD_COS = Math.cos((150 * Math.PI) / 180)

/**
 * `pos`, `idx`: the stitched mesh (relative coordinates); `plan`, `grid`: its tiles
 * (meshTiles.js); `fillHoles`: the run fills small holes. → { idx (the mesh's triangles and those added), closed (loops), left (small
 * openings it could not close), added (triangles), seamEdges, openSeamEdges (of the edges
 * beside a seam, after closing) }
 */
export function closeSeamSlits(pos, idx, plan, grid, { maxLeaves = 16, fillHoles = true } = {}) {
  const nV = pos.length / 3
  const nT = idx.length / 3
  const { axes } = plan
  const { origin, leaf } = grid
  // How many cells a vertex is from the nearest border between tiles.
  const cores = plan.tiles.map((t) => t.core)
  const fromSeam = (v) => {
    const u = (pos[3 * v + axes[0]] - origin[axes[0]]) / leaf,
      w = (pos[3 * v + axes[1]] - origin[axes[1]]) / leaf
    let least = Infinity
    for (const { a0, a1, b0, b1 } of cores) {
      const du = Math.max(a0 - u, u - a1),
        dw = Math.max(b0 - w, w - b1)
      // Inside, the nearest side (a side at infinity is none); outside, the nearest point.
      const d = du <= 0 && dw <= 0 ? -Math.max(du, dw) : Math.hypot(Math.max(du, 0), Math.max(dw, 0))
      if (d < least) least = d
    }
    return least
  }
  // Near: close enough that an opening beside a seam can have a corner there.
  const near = new Uint8Array(nV)
  for (let v = 0; v < nV; v++) near[v] = fromSeam(v) <= maxLeaves + 2 ? 1 : 0

  // The directed edges with an end near a seam → their triangle. An edge and its reverse are
  // both listed, or the reverse does not exist: every triangle with that end is read.
  const key = (a, b) => a * nV + b
  let listed = 0
  for (let t = 0; t < nT; t++) if (near[idx[3 * t]] || near[idx[3 * t + 1]] || near[idx[3 * t + 2]]) listed++
  const triangleOf = createCellIndex(4 * listed)
  const tri = (t, k) => (t < nT ? idx[3 * t + k] : added[3 * (t - nT) + k])
  const added = []
  // Edges that two triangles run the same way, where both tiles of a seam kept one on the
  // same side: neither is open, and a triangle added on it would be its third.
  const doubled = new Set()
  const addEdges = (t) => {
    for (let e = 0; e < 3; e++) {
      const a = tri(t, e),
        b = tri(t, (e + 1) % 3)
      if (!(near[a] || near[b])) continue
      if (triangleOf.get(key(a, b), -1) >= 0) doubled.add(key(a, b))
      triangleOf.set(key(a, b), t)
    }
  }
  for (let t = 0; t < nT; t++) addEdges(t)
  const has = (a, b) => triangleOf.get(key(a, b), -1) >= 0
  const open = (a, b) => !has(b, a) && !doubled.has(key(a, b))

  // The boundary edge that follows a → b of triangle t: around b, triangle by triangle, to
  // the next edge leaving it that no other triangle has. null where the fan cannot be read.
  const next = (a, b) => {
    let t = triangleOf.get(key(a, b), -1)
    for (let turns = 0; turns < 64 && t >= 0; turns++) {
      let c = -1
      for (let e = 0; e < 3; e++) if (tri(t, e) === b) c = tri(t, (e + 1) % 3)
      if (!(near[b] || near[c])) return null
      if (open(b, c)) return c
      t = triangleOf.get(key(c, b), -1)
    }
    return null
  }

  const unit = (x, y, z) => {
    const l = Math.hypot(x, y, z)
    return l > 0 ? [x / l, y / l, z / l] : [0, 0, 0]
  }
  const cross = (a, b, c) => {
    const ux = pos[3 * b] - pos[3 * a],
      uy = pos[3 * b + 1] - pos[3 * a + 1],
      uz = pos[3 * b + 2] - pos[3 * a + 2]
    const vx = pos[3 * c] - pos[3 * a],
      vy = pos[3 * c + 1] - pos[3 * a + 1],
      vz = pos[3 * c + 2] - pos[3 * a + 2]
    return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
  }
  const normal = (a, b, c) => unit(...cross(a, b, c))
  const cos = (p, q) => ((p[0] || p[1] || p[2]) && (q[0] || q[1] || q[2]) ? p[0] * q[0] + p[1] * q[1] + p[2] * q[2] : 1)

  // The triangles that close the polygon `ring` (corners in the order the new triangles run
  // it), or null. `outer[i]`: the normal of the mesh's triangle along ring[i] → ring[i + 1].
  const triangulate = (ring, outer) => {
    const n = ring.length
    const worst = new Float64Array(n * n),
      area = new Float64Array(n * n),
      apex = new Int32Array(n * n).fill(-1)
    const normals = new Array(n * n)
    const beside = (i, k) => (k === i + 1 ? outer[i] : normals[i * n + k])
    for (let i = 0; i + 1 < n; i++) worst[i * n + i + 1] = -1
    for (let span = 2; span < n; span++) {
      for (let i = 0; i + span < n; i++) {
        const k = i + span
        const at = i * n + k
        worst[at] = Infinity
        // The diagonal i–k must be a new edge (the last span closes the ring's own edge).
        if (span < n - 1 && (has(ring[i], ring[k]) || has(ring[k], ring[i]))) continue
        for (let m = i + 1; m < k; m++) {
          const left = i * n + m,
            right = m * n + k
          if (worst[left] === Infinity || worst[right] === Infinity) continue
          const face = cross(ring[i], ring[m], ring[k])
          const size = Math.hypot(...face) / 2
          const nf = unit(...face)
          // As badness: 1 − cos, so that a larger value is a sharper fold.
          let bad = Math.max(worst[left], worst[right], 1 - cos(nf, beside(i, m)), 1 - cos(nf, beside(m, k)))
          if (span === n - 1) bad = Math.max(bad, 1 - cos(nf, outer[n - 1]))
          const total = area[left] + area[right] + size
          if (bad < worst[at] - 1e-9 || (bad <= worst[at] + 1e-9 && total < area[at])) {
            worst[at] = bad
            area[at] = total
            apex[at] = m
            normals[at] = nf
          }
        }
      }
    }
    if (!(worst[n - 1] <= 1 - FOLD_COS)) return null
    const out = []
    const stack = [[0, n - 1]]
    while (stack.length) {
      const [i, k] = stack.pop()
      if (k < i + 2) continue
      const m = apex[i * n + k]
      out.push(ring[i], ring[m], ring[k])
      stack.push([i, m], [m, k])
    }
    return out
  }

  let closed = 0,
    left = 0
  const fill = (loop) => {
    if (loop.length < 3 || loop.length > MAX_LOOP_EDGES) return
    let nearest = Infinity
    const lo = [Infinity, Infinity, Infinity],
      hi = [-Infinity, -Infinity, -Infinity]
    for (const v of loop) {
      nearest = Math.min(nearest, fromSeam(v))
      for (let k = 0; k < 3; k++) {
        lo[k] = Math.min(lo[k], pos[3 * v + k])
        hi[k] = Math.max(hi[k], pos[3 * v + k])
      }
    }
    if (nearest > SEAM_CELLS || Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) > maxLeaves * leaf) return
    if (!fillHoles && loop.some((v) => fromSeam(v) > SEAM_CELLS)) return
    // The new triangles run each boundary edge backwards.
    const ring = loop.slice().reverse()
    const outer = ring.map((a, i) => {
      const t = triangleOf.get(key(ring[(i + 1) % ring.length], a), -1)
      return t < 0 ? [0, 0, 0] : normal(tri(t, 0), tri(t, 1), tri(t, 2))
    })
    const faces = triangulate(ring, outer)
    // A lone triangle's own rim would only get the same triangle back, the other way round.
    if (ring.length === 3 && sameTriangle(ring)) return
    if (!faces) return void left++
    for (let f = 0; f < faces.length; f += 3) {
      added.push(faces[f], faces[f + 1], faces[f + 2])
      addEdges(nT + added.length / 3 - 1)
    }
    closed++
  }
  const sameTriangle = (ring) => {
    const t = triangleOf.get(key(ring[1], ring[0]), -1)
    return t >= 0 && ring.every((v) => tri(t, 0) === v || tri(t, 1) === v || tri(t, 2) === v)
  }

  // Trace the loops from the edges beside a seam. A loop that passes a vertex twice is cut
  // there into simple ones, each closed on its own.
  const seen = createCellIndex(1024)
  for (let t = 0; t < nT; t++) {
    for (let e = 0; e < 3; e++) {
      const a = idx[3 * t + e],
        b = idx[3 * t + ((e + 1) % 3)]
      const apart = !(near[a] || near[b]) || !open(a, b) || seen.get(key(a, b), 0)
      if (apart || (fromSeam(a) > SEAM_CELLS && fromSeam(b) > SEAM_CELLS)) continue
      const path = [a]
      const where = new Map([[a, 0]])
      const loops = []
      let from = a,
        to = b,
        whole = false
      for (;;) {
        seen.set(key(from, to), 1)
        const at = where.get(to)
        if (at !== undefined) {
          const loop = path.splice(at + 1)
          for (const v of loop) where.delete(v)
          loops.push([to, ...loop])
          if (to === a) {
            whole = true
            break
          }
        } else {
          where.set(to, path.length)
          path.push(to)
        }
        const c = next(from, to)
        if (c === null || seen.get(key(to, c), 0)) break
        from = to
        to = c
      }
      // Of a loop that was not read to its end, the simple ones cut off it are still closed.
      if (whole || loops.length) for (const loop of loops) fill(loop)
    }
  }

  const out = new Uint32Array(idx.length + added.length)
  out.set(idx)
  out.set(added, idx.length)
  // The edges beside a seam that are still open.
  let seamEdges = 0,
    openSeamEdges = 0
  const counted = createCellIndex(1024)
  for (let t = 0; t < out.length / 3; t++) {
    for (let e = 0; e < 3; e++) {
      const a = out[3 * t + e],
        b = out[3 * t + ((e + 1) % 3)]
      if (!(near[a] && near[b]) || fromSeam(a) > 1 || fromSeam(b) > 1) continue
      const k = a < b ? key(a, b) : key(b, a)
      if (counted.get(k, 0)) continue
      counted.set(k, 1)
      seamEdges++
      if (open(a, b)) openSeamEdges++
    }
  }
  return { idx: out, closed, left, added: added.length / 3, seamEdges, openSeamEdges }
}
