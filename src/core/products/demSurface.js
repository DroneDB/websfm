// The top-surface DEM's rules: what a cell takes from its sorted heights, and the two
// repairs of the grid that follow. Pure. Every result depends only on the values of the
// plane, never on the order of the points or of the blocks, and on no cell farther than
// SURFACE_REACH: a tiled DEM with that halo comes out as the whole grid does.
//
// Why not the highest point, the median or a percentile: a crown seen through, or the
// wall under a roof edge, puts points of two surfaces into one cell. The median then takes
// whichever has more of them, the ground under a crown; the highest point takes every
// wrong one above the surface and, on a slope, the cell's upper edge. The highest group
// of heights is the top surface alone where there are two, and the median where there is
// one.

import { DEM_SURFACE_TUNING as T } from '../tuning.js'

/** How far, in cells, a cell's value can depend on others through repairSurface. */
export const SURFACE_REACH = T.seeThroughReach + T.patchPasses * (T.patchSide + 1) + 1

/** Working memory of repairSurface per cell: the copy the see-through test reads, and the
 *  patches' marks, queue and refill. */
export const SURFACE_REPAIR_BYTES_PER_CELL = 14

/**
 * The height of a cell whose heights `zs[a … b)` are sorted ascending: they are split
 * where two are more than `gap` apart, and the highest group holding at least
 * `groupShare` of them (at least `groupLeast`, all of a cell that has fewer) gives its
 * median. No such group: the median of the cell.
 */
export function topHeight(zs, a, b, gap) {
  const n = b - a
  const least = Math.min(n, Math.max(T.groupLeast, Math.ceil(T.groupShare * n)))
  let end = b
  for (let j = b - 1; j >= a; j--) {
    if (j > a && zs[j] - zs[j - 1] <= gap) continue
    if (end - j >= least) return zs[j + ((end - j) >> 1)]
    end = j
  }
  return zs[a + (n >> 1)]
}

// The four directions of the see-through test, a step and its opposite.
const AXES = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
]

// A cell that cells within reach stand higher than on both sides, in all four directions,
// is a look through the surface there: it takes the level of the four lower sides.
function closeSeeThrough(data, measured, width, height, step) {
  const from = Float32Array.from(data)
  const levels = [0, 0, 0, 0]
  const reach = T.seeThroughReach
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const v = from[i]
      if (Number.isNaN(v)) continue
      let axis = 0
      for (; axis < 4; axis++) {
        const dx = AXES[axis][0],
          dy = AXES[axis][1]
        let lower = Infinity
        for (let side = 1; side >= -1; side -= 2) {
          let top = -Infinity
          for (let d = 1; d <= reach; d++) {
            const xx = x + side * d * dx,
              yy = y + side * d * dy
            if (xx < 0 || yy < 0 || xx >= width || yy >= height) break
            const u = from[yy * width + xx]
            if (u > top) top = u
          }
          if (top < lower) lower = top
          if (!(lower - v > step)) break
        }
        if (!(lower - v > step)) break
        levels[axis] = lower
      }
      if (axis < 4) continue
      levels.sort((p, q) => p - q)
      data[i] = levels[2]
      measured[i] = 0
    }
  }
}

// The patches of neighbours within `step` of each other that stand in the air: small, and
// above most of what surrounds them. → each one's cells, in no order that matters.
function raisedPatches(data, width, height, step) {
  const n = width * height
  const seen = new Uint8Array(n)
  const queue = new Int32Array(n)
  const patches = []
  for (let first = 0; first < n; first++) {
    if (seen[first] || Number.isNaN(data[first])) continue
    let head = 0,
      tail = 0,
      higher = 0,
      lower = 0,
      empty = 0
    queue[tail++] = first
    seen[first] = 1
    const visit = (j, v) => {
      const u = data[j]
      if (Number.isNaN(u)) empty++
      else if (Math.abs(u - v) <= step) {
        if (!seen[j]) {
          seen[j] = 1
          queue[tail++] = j
        }
      } else if (u > v) higher++
      else lower++
    }
    while (head < tail) {
      const k = queue[head++],
        x = k % width,
        v = data[k]
      if (x > 0) visit(k - 1, v)
      if (x < width - 1) visit(k + 1, v)
      if (k >= width) visit(k - width, v)
      if (k < n - width) visit(k + width, v)
    }
    if (tail > T.patchCells || !lower) continue
    if (!(lower >= T.patchLowerShare * (lower + higher) && lower >= T.patchLowerOfAll * (lower + higher + empty)))
      continue
    let x0 = width,
      x1 = 0,
      y0 = height,
      y1 = 0
    for (let t = 0; t < tail; t++) {
      const x = queue[t] % width,
        y = (queue[t] / width) | 0
      x0 = Math.min(x0, x)
      x1 = Math.max(x1, x)
      y0 = Math.min(y0, y)
      y1 = Math.max(y1, y)
    }
    if (x1 - x0 < T.patchSide && y1 - y0 < T.patchSide) patches.push(queue.slice(0, tail))
  }
  return patches
}

// Each patch is filled from the cells around it, ring by ring inward, each the mean of its
// neighbours that are in no patch or already filled in this one: no patch reads another's
// cells, so their order does not matter. A cell nothing reaches is left empty.
function refillPatches(data, measured, width, height, patches) {
  const patchOf = new Int32Array(width * height)
  patches.forEach((cells, p) => {
    for (const k of cells) patchOf[k] = p + 1
  })
  const filled = new Uint8Array(width * height)
  patches.forEach((cells, p) => {
    let left = Array.from(cells).sort((a, b) => a - b)
    while (left.length) {
      const next = [],
        ring = []
      for (const k of left) {
        const x = k % width,
          y = (k / width) | 0
        let sum = 0,
          count = 0
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx,
              yy = y + dy
            if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue
            const j = yy * width + xx
            if (patchOf[j] && !(patchOf[j] === p + 1 && filled[j])) continue
            if (Number.isNaN(data[j])) continue
            sum += data[j]
            count++
          }
        if (count) ring.push([k, sum / count])
        else next.push(k)
      }
      if (!ring.length) break
      for (const [k, v] of ring) {
        data[k] = v
        measured[k] = 0
        filled[k] = 1
      }
      left = next
    }
    for (const k of left) {
      data[k] = NaN
      measured[k] = 0
    }
  })
}

/**
 * The repairs of a plane of cell heights (NaN = empty) whose cells hold their topHeight:
 * see-through cells closed, then clumps of wrong points in the air replaced by what is
 * around them. A cell that no longer holds a height of its own points loses its mark in
 * `measured`. Writes into both.
 */
export function repairSurface(data, measured, width, height, gsd) {
  const step = T.stepCells * gsd
  closeSeeThrough(data, measured, width, height, step)
  for (let pass = 0; pass < T.patchPasses; pass++) {
    const patches = raisedPatches(data, width, height, step)
    if (!patches.length) break
    refillPatches(data, measured, width, height, patches)
  }
}
