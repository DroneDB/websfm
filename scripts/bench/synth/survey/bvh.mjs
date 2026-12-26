// A bounding volume hierarchy over triangles for nearest-hit rays (binned surface-area
// heuristic), in typed arrays on shared memory so that every worker reads one copy.

const LEAF = 4
const BINS = 16

export const shared = (Type, length) => new Type(new SharedArrayBuffer(length * Type.BYTES_PER_ELEMENT))

/**
 * @param {Float64Array} corners  9 numbers per triangle
 * @returns {{ tri: Float64Array, order: Uint32Array, bounds: Float64Array, links: Int32Array }}
 *   `tri`: corner 0 and the two edges, in leaf order; `order[i]`: the input triangle at
 *   place i; per node 6 bounds and 2 links: [first, count] of a leaf, [second child, 0] of
 *   an inner node, whose first child is the next node.
 */
export function buildBvh(corners) {
  const n = corners.length / 9
  const lo = new Float64Array(n * 3),
    hi = new Float64Array(n * 3),
    mid = new Float64Array(n * 3)
  for (let t = 0; t < n; t++)
    for (let a = 0; a < 3; a++) {
      const p = corners[t * 9 + a],
        q = corners[t * 9 + 3 + a],
        r = corners[t * 9 + 6 + a]
      lo[t * 3 + a] = Math.min(p, q, r)
      hi[t * 3 + a] = Math.max(p, q, r)
      mid[t * 3 + a] = (lo[t * 3 + a] + hi[t * 3 + a]) / 2
    }
  const order = shared(Uint32Array, n)
  for (let t = 0; t < n; t++) order[t] = t
  const bounds = [],
    links = []

  const grow = (box, l, h, i) => {
    for (let a = 0; a < 3; a++) {
      if (l[i + a] < box[a]) box[a] = l[i + a]
      if (h[i + a] > box[a + 3]) box[a + 3] = h[i + a]
    }
  }
  const empty = () => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  const area = (b) => {
    const x = b[3] - b[0],
      y = b[4] - b[1],
      z = b[5] - b[2]
    return x >= 0 ? x * y + y * z + z * x : 0
  }

  const build = (first, count) => {
    const node = links.length / 2
    const box = empty(),
      centres = empty()
    for (let i = first; i < first + count; i++) {
      grow(box, lo, hi, order[i] * 3)
      grow(centres, mid, mid, order[i] * 3)
    }
    bounds.push(...box)
    links.push(first, count)
    if (count <= LEAF) return node

    let best = null
    for (let axis = 0; axis < 3; axis++) {
      const from = centres[axis],
        span = centres[axis + 3] - from
      if (!(span > 0)) continue
      const bins = Array.from({ length: BINS }, () => ({ box: empty(), count: 0 }))
      const binOf = (t) => Math.min(BINS - 1, Math.floor(((mid[t * 3 + axis] - from) / span) * BINS))
      for (let i = first; i < first + count; i++) {
        const bin = bins[binOf(order[i])]
        bin.count++
        grow(bin.box, lo, hi, order[i] * 3)
      }
      const rightArea = new Array(BINS),
        rightCount = new Array(BINS)
      const acc = empty()
      let c = 0
      for (let b = BINS - 1; b > 0; b--) {
        grow(acc, bins[b].box, bins[b].box.slice(3), 0)
        c += bins[b].count
        rightArea[b] = area(acc)
        rightCount[b] = c
      }
      const left = empty()
      c = 0
      for (let b = 0; b < BINS - 1; b++) {
        grow(left, bins[b].box, bins[b].box.slice(3), 0)
        c += bins[b].count
        if (!c || !rightCount[b + 1]) continue
        const cost = area(left) * c + rightArea[b + 1] * rightCount[b + 1]
        if (!best || cost < best.cost) best = { cost, axis, from, span, split: b }
      }
    }

    let middle = first
    if (best) {
      for (let i = first; i < first + count; i++) {
        const t = order[i]
        const bin = Math.min(BINS - 1, Math.floor(((mid[t * 3 + best.axis] - best.from) / best.span) * BINS))
        if (bin <= best.split) {
          order[i] = order[middle]
          order[middle++] = t
        }
      }
    }
    // All centres in one place: halve the list.
    if (middle === first || middle === first + count) middle = first + (count >> 1)
    build(first, middle - first)
    links[node * 2] = build(middle, first + count - middle)
    links[node * 2 + 1] = 0
    return node
  }
  if (n) build(0, n)

  const tri = shared(Float64Array, n * 9)
  for (let i = 0; i < n; i++) {
    const s = order[i] * 9
    for (let a = 0; a < 3; a++) {
      tri[i * 9 + a] = corners[s + a]
      tri[i * 9 + 3 + a] = corners[s + 3 + a] - corners[s + a]
      tri[i * 9 + 6 + a] = corners[s + 6 + a] - corners[s + a]
    }
  }
  const sharedBounds = shared(Float64Array, bounds.length)
  sharedBounds.set(bounds)
  const sharedLinks = shared(Int32Array, links.length)
  sharedLinks.set(links)
  return { tri, order, bounds: sharedBounds, links: sharedLinks }
}

/**
 * A nearest-hit caster over a built hierarchy. `cast` returns the triangle's place (or −1)
 * and leaves `t` (in lengths of the direction), `u`, `v` and `back` (the ray met the side
 * from which the corners run clockwise) on the caster. The last hit is tried first, which
 * prunes most of the tree for a neighbouring ray; `reset` forgets it.
 */
export function makeCaster({ tri, bounds, links }) {
  const stack = new Int32Array(128)
  let last = -1
  let ox, oy, oz, dx, dy, dz, ix, iy, iz
  let best, bestTri, bestU, bestV, bestBack

  // Möller–Trumbore, both sides; the small tolerance closes the edge between neighbours.
  const test = (i) => {
    const k = i * 9
    const e1x = tri[k + 3],
      e1y = tri[k + 4],
      e1z = tri[k + 5],
      e2x = tri[k + 6],
      e2y = tri[k + 7],
      e2z = tri[k + 8]
    const px = dy * e2z - dz * e2y,
      py = dz * e2x - dx * e2z,
      pz = dx * e2y - dy * e2x
    const det = e1x * px + e1y * py + e1z * pz
    if (det === 0) return
    const inv = 1 / det
    const sx = ox - tri[k],
      sy = oy - tri[k + 1],
      sz = oz - tri[k + 2]
    const u = (sx * px + sy * py + sz * pz) * inv
    if (u < -1e-10 || u > 1 + 1e-10) return
    const qx = sy * e1z - sz * e1y,
      qy = sz * e1x - sx * e1z,
      qz = sx * e1y - sy * e1x
    const v = (dx * qx + dy * qy + dz * qz) * inv
    if (v < -1e-10 || u + v > 1 + 1e-10) return
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv
    if (t > 0 && t < best) {
      best = t
      bestTri = i
      bestU = u
      bestV = v
      bestBack = det < 0
    }
  }

  // Where the ray enters a node's box, or Infinity when it misses it before `best`.
  const enter = (node) => {
    const b = node * 6
    let a = (bounds[b] - ox) * ix,
      c = (bounds[b + 3] - ox) * ix
    let near = a < c ? a : c,
      far = a < c ? c : a
    a = (bounds[b + 1] - oy) * iy
    c = (bounds[b + 4] - oy) * iy
    near = Math.max(near, a < c ? a : c)
    far = Math.min(far, a < c ? c : a)
    a = (bounds[b + 2] - oz) * iz
    c = (bounds[b + 5] - oz) * iz
    near = Math.max(near, a < c ? a : c)
    far = Math.min(far, a < c ? c : a)
    return far >= near && far >= 0 && near < best ? near : Infinity
  }

  const caster = {
    t: 0,
    u: 0,
    v: 0,
    back: false,
    reset() {
      last = -1
    },
    cast(x, y, z, vx, vy, vz) {
      ox = x
      oy = y
      oz = z
      // A zero component would give 0 · ∞ in the box test.
      dx = vx || 1e-300
      dy = vy || 1e-300
      dz = vz || 1e-300
      ix = 1 / dx
      iy = 1 / dy
      iz = 1 / dz
      best = Infinity
      bestTri = -1
      if (last >= 0) test(last)
      let top = 0
      if (links.length && enter(0) !== Infinity) stack[top++] = 0
      while (top) {
        const node = stack[--top]
        const first = links[node * 2],
          count = links[node * 2 + 1]
        if (count) {
          for (let i = first; i < first + count; i++) test(i)
          continue
        }
        const a = node + 1,
          b = first
        const ta = enter(a),
          tb = enter(b)
        // The nearer child is taken first.
        if (ta < tb) {
          if (tb !== Infinity) stack[top++] = b
          stack[top++] = a
        } else {
          if (ta !== Infinity) stack[top++] = a
          if (tb !== Infinity) stack[top++] = b
        }
      }
      last = bestTri
      caster.t = best
      caster.u = bestU
      caster.v = bestV
      caster.back = bestTri >= 0 && bestBack
      return bestTri
    },
  }
  return caster
}
