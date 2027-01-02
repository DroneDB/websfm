// The top-surface DEM's rules: what a cell takes from its sorted heights, and the two
// repairs of the grid that follow. Pure. Every result depends only on the values of the
// planes, never on the order of the points or of the blocks, and on no cell farther than
// SURFACE_REACH: a tiled DEM with that halo comes out as the whole grid does.
//
// Why not the highest point, the median or a percentile: a crown seen through, or the
// wall under a roof edge, puts points of two surfaces into one cell. The median then takes
// whichever has more of them, the ground under a crown; the highest point takes every
// wrong one above the surface and, on a slope, the cell's upper edge. The highest group
// of heights is the top surface alone where there are two, and the median where there is
// one.
//
// Neither repair goes by size alone, for at a coarse cell a house is as few cells as a
// clump of wrong points. What decides is what the cloud measured: an object holds about as
// many points a cell as the ground around it, and little of that ground is seen under it;
// a look through a surface, or a clump of wrong matches in the air, does not. Each cell
// therefore carries the number of all its points and of those far below its height. All of
// its points, not those of its height alone: a cell that an object covers in part holds
// its share of the object and the rest of the ground, so the count does not depend on
// where the object lies on the grid.

import { DEM_SURFACE_TUNING as T } from '../tuning.js'

/** How far, in cells, a cell's value can depend on others through repairSurface. */
export const SURFACE_REACH = T.seeThroughReach + T.gapWindowCells + T.patchPasses * (T.patchSide + 1) + 7

/** Working memory of repairSurface per cell: its points and those below its height (4),
 *  those that agree with it, the mean of their middle half and their variance (10), the gaps'
 *  levels and surroundings (8), and the patches' marks, queue and refill (10), which are gone
 *  before the noise step takes its copy of the heights and the scatter of each (8). */
export const SURFACE_REPAIR_BYTES_PER_CELL = 32

// The most points a cell's count holds (Uint16).
const MOST_POINTS = 65535

// As many of a cell's `n` points as make a surface of their own; fewer are stray ones.
const surfacePoints = (n) => Math.max(T.groupLeast, Math.ceil(T.groupShare * n))

/**
 * The height of a cell whose heights `zs[a … b)` are sorted ascending: they are split
 * where two are more than `gap` apart, and the highest group holding at least
 * `groupShare` of them (at least `groupLeast`, all of a cell that has fewer) gives its
 * median. No such group: the median of the cell.
 */
export function topHeight(zs, a, b, gap) {
  const n = b - a
  const least = Math.min(n, surfacePoints(n))
  let end = b
  for (let j = b - 1; j >= a; j--) {
    if (j > a && zs[j] - zs[j - 1] <= gap) continue
    if (end - j >= least) return zs[j + ((end - j) >> 1)]
    end = j
  }
  return zs[a + (n >> 1)]
}

/** The middle of the sorted `values[0 … n)`: of an even count, the one of its middle two
 *  nearer `own`, so that medians do not pull a scattered surface down. */
export function middleOf(values, n, own) {
  const low = values[(n - 1) >> 1],
    high = values[n >> 1]
  return own - low <= high - own ? low : high
}

/** The planes of a window's cells that repairSurface works on. */
export function surfaceCells(cells) {
  return {
    data: new Float32Array(cells).fill(NaN),
    points: new Uint16Array(cells),
    below: new Uint16Array(cells),
    agree: new Uint16Array(cells),
    middle: new Float32Array(cells),
    spread: new Float32Array(cells),
  }
}

/** Set cell `i` of `cells` (surfaceCells) from its heights `zs[a … b)`, sorted ascending,
 *  at cell size `gsd`. `middle` keeps the mean of the middle half of the points that agree with
 *  it, which scatters less than the one in the middle and follows no few far ones, as a mean
 *  of all does; `spread` their variance. */
export function takeSurface(cells, i, zs, a, b, gsd) {
  const z = topHeight(zs, a, b, T.groupGapCells * gsd)
  cells.data[i] = z
  cells.points[i] = Math.min(MOST_POINTS, b - a)
  let j = a
  while (j < b && zs[j] < z - T.stepCells * gsd) j++
  cells.below[i] = Math.min(MOST_POINTS, j - a)
  let first = j,
    agree = 0,
    sum = 0,
    squares = 0
  for (let k = j; k < b; k++) {
    const d = zs[k] - z
    if (Math.abs(d) > T.groupGapCells * gsd) continue
    if (!agree++) first = k
    sum += d
    squares += d * d
  }
  const outer = agree >> 2
  let middle = 0
  for (let k = first + outer; k < first + agree - outer; k++) middle += zs[k] - z
  cells.middle[i] = z + middle / (agree - 2 * outer)
  cells.agree[i] = Math.min(MOST_POINTS, agree)
  if (agree > 1) cells.spread[i] = Math.max(0, squares - (sum * sum) / agree) / (agree - 1)
}

// The four directions of the see-through test, a step and its opposite.
const AXES = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
]

// The cells that cells within reach stand higher than on both sides, in all four
// directions: the level each would take (that of the four lower sides), and the points of
// the eight cells that stand highest around it.
function lowCells(data, points, width, height, step) {
  const level = new Float32Array(width * height).fill(NaN)
  const around = new Uint32Array(width * height)
  const levels = [0, 0, 0, 0]
  const reach = T.seeThroughReach
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const v = data[i]
      if (Number.isNaN(v)) continue
      let axis = 0,
        sum = 0
      for (; axis < 4; axis++) {
        const dx = AXES[axis][0],
          dy = AXES[axis][1]
        let lower = Infinity
        for (let side = 1; side >= -1; side -= 2) {
          let top = -Infinity,
            at = 0
          for (let d = 1; d <= reach; d++) {
            const xx = x + side * d * dx,
              yy = y + side * d * dy
            if (xx < 0 || yy < 0 || xx >= width || yy >= height) break
            const u = data[yy * width + xx]
            if (u > top) {
              top = u
              at = yy * width + xx
            }
          }
          if (top < lower) lower = top
          if (!(lower - v > step)) break
          sum += points[at]
        }
        if (!(lower - v > step)) break
        levels[axis] = lower
      }
      if (axis < 4) continue
      levels.sort((p, q) => p - q)
      level[i] = levels[2]
      around[i] = sum
    }
  }
  return { level, around }
}

// Whether low cell (x, y) belongs to a floor and not to a look through the surface: the
// low cells of the square around it are many, and they hold about as many points a cell as
// what stands around them (`supportShare` of it): an inner yard, not a gap in a crown.
function isFloor(x, y, { level, around }, points, width, height) {
  const r = T.gapWindowCells
  let count = 0,
    own = 0,
    higher = 0
  for (let yy = Math.max(0, y - r); yy <= Math.min(height - 1, y + r); yy++)
    for (let xx = Math.max(0, x - r); xx <= Math.min(width - 1, x + r); xx++) {
      const j = yy * width + xx
      if (Number.isNaN(level[j])) continue
      count++
      own += points[j]
      higher += around[j]
    }
  return count >= T.gapFloorCells && own * 8 >= T.supportShare * higher
}

// A low cell that is not a floor is a look through the surface there: it takes its level.
function closeSeeThrough({ data, points, below }, measured, width, height, step) {
  const low = lowCells(data, points, width, height, step)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (Number.isNaN(low.level[i]) || isFloor(x, y, low, points, width, height)) continue
      data[i] = low.level[i]
      measured[i] = 0
      below[i] = points[i] // all of them lie under the level it took
    }
}

// The patches of neighbours within `step` of each other that are clumps of wrong points in
// the air: small, above most of what surrounds them, and not an object. An object was
// measured like what is around it: it holds at least `supportShare` as many points a cell
// as the cells below around it, and the points seen far under it, a cell, are fewer than
// `underShare` of those. A roof has nothing under it and a crown lets little through,
// while the ground under a clump in the air is seen as well as the ground beside it.
// → each patch's cells, in no order that matters.
function raisedPatches({ data, points, below }, width, height, step) {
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
      empty = 0,
      own = 0, // the points of the patch's cells
      under = 0, // those of them far below
      around = 0 // the points of the lower cells beside it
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
      else {
        lower++
        around += points[j]
      }
    }
    while (head < tail) {
      const k = queue[head++],
        x = k % width,
        v = data[k]
      own += points[k]
      under += below[k]
      if (x > 0) visit(k - 1, v)
      if (x < width - 1) visit(k + 1, v)
      if (k >= width) visit(k - width, v)
      if (k < n - width) visit(k + width, v)
    }
    if (tail > T.patchCells || !lower) continue
    if (!(lower >= T.patchLowerShare * (lower + higher) && lower >= T.patchLowerOfAll * (lower + higher + empty)))
      continue
    // (means compared as products of sums, so that nothing depends on the cells' order.
    // How many points the ground holds a cell counts the empty cells beside the patch
    // too, or ground sampled thinly would seem dense.)
    if (own * lower >= T.supportShare * around * tail && under * (lower + empty) < T.underShare * around * tail)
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
function refillPatches({ data, points, below }, measured, width, height, patches) {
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
        // No height of its own points: all of them count as under it in a later pass.
        below[k] = points[k]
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
 * The repairs of the planes of a window's cells (surfaceCells, set by takeSurface; NaN =
 * empty): see-through cells closed, then, with `fromPhotos`, clumps of wrong points in
 * the air replaced by what is around them and the noise of the heights taken off. A cell
 * that no longer holds a height of its own points loses its mark in `measured`. Writes
 * into `cells` and `measured`.
 *
 * `fromPhotos` is for a cloud made from photos, whose wrong matches make such clumps and
 * whose depths scatter. A scanner's cloud has neither, and its crown tips look like
 * clumps: an imported cloud keeps its heights, for a clump that stays is better than a
 * tree that goes.
 */
export function repairSurface(cells, measured, width, height, gsd, { fromPhotos = true } = {}) {
  const step = T.stepCells * gsd
  closeSeeThrough(cells, measured, width, height, step)
  if (!fromPhotos) return
  for (let pass = 0; pass < T.patchPasses; pass++) {
    const patches = raisedPatches(cells, width, height, step)
    if (!patches.length) break
    refillPatches(cells, measured, width, height, patches)
  }
  smoothNoise(cells, measured, width, height, gsd)
}

// Each measured cell of `data` that `acts(i)` takes `take(its height, around, n)`,
// `around[0 … n)` the heights of the measured cells of its 3×3 neighbourhood as they were,
// ascending. In place: the row above is kept as it was.
function filterMeasured(data, measured, width, height, acts, take) {
  let above = new Float32Array(width),
    row = new Float32Array(width)
  const around = new Float32Array(9)
  for (let y = 0; y < height; y++) {
    const base = y * width
    row.set(data.subarray(base, base + width))
    for (let x = 0; x < width; x++) {
      if (!measured[base + x] || !acts(base + x)) continue
      let n = 0
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= height) continue
        for (let xx = Math.max(0, x - 1); xx <= Math.min(width - 1, x + 1); xx++) {
          if (!measured[yy * width + xx]) continue
          const v = dy < 0 ? above[xx] : dy > 0 ? data[yy * width + xx] : row[xx]
          let j = n++
          for (; j > 0 && around[j - 1] > v; j--) around[j] = around[j - 1]
          around[j] = v
        }
      }
      data[base + x] = take(row[x], around, n)
    }
    ;[above, row] = [row, above]
  }
}

// The scatter of the depths off the measured cells, without moving a step between two
// surfaces. A cell whose own points do not settle its height, fewer than `trustedPoints` of
// them agreeing, takes the median of those around it where it is within `noiseCells` of it,
// then the mean of those within `groupGapCells` of its own (the sigma filter of Lee, 1983).
// Where nearly all points of another agree, it takes the mean of the middle half of them and
// is weighed against the cells around it: settleHeights.
function smoothNoise(cells, measured, width, height, gsd) {
  const { data, points, agree, middle } = cells
  const speckle = T.noiseCells * gsd,
    same = T.groupGapCells * gsd
  // Whether the points of a cell off its height are stray ones. More of them lie on another
  // surface, as in leaves and at the rim of a roof, and what they differ by is no noise alone.
  const even = (i) => points[i] - agree[i] < surfacePoints(points[i])
  const scratch = new Float32Array(data.length)
  const scatter = scatterOfHeights(cells, measured, even, width, height, gsd, scratch)
  const doubtful = (i) => agree[i] < T.trustedPoints
  filterMeasured(data, measured, width, height, doubtful, (v, around, n) => {
    const median = middleOf(around, n, v)
    return Math.abs(v - median) <= speckle ? median : v
  })
  filterMeasured(data, measured, width, height, doubtful, (v, around, n) => {
    let sum = -0, // so that the mean of -0 alone stays -0
      count = 0
    for (let k = 0; k < n; k++)
      if (Math.abs(around[k] - v) <= same) {
        sum += around[k]
        count++
      }
    return sum / count
  })
  // Of the cells filtered above little scatter is left: they count as exact, and stay. So do
  // those with points on another surface.
  for (let i = 0; i < data.length; i++) {
    if (measured[i] && !doubtful(i) && even(i)) data[i] = middle[i]
    else scatter[i] = 0
  }
  settleHeights(data, scatter, width, height, same, measured, scratch)
}

// The variance each measured cell's height has from the scatter of its points: theirs,
// pooled with those of the 3 × 3 cells around it, for a few points say little of their own
// scatter, less what the slope alone spreads inside a cell, over the number of them; and a
// fifth more, which the mean of the middle half of some points scatters above that of all.
// Not pooled are cells with points on two surfaces, and those rougher than the cell itself by
// more than `clearErrors` standard errors: grass says nothing of the kerb beside it. They are
// compared by the logarithm of their variance, whose own variance is 2 over the points less one.
// `logs`: room for a number a cell.
function scatterOfHeights({ data, agree, spread }, measured, even, width, height, gsd, logs) {
  const out = new Float32Array(width * height)
  const steepest = (T.groupGapCells * gsd) ** 2
  const clear = 2 * T.clearErrors ** 2
  const at = (x, y) =>
    x >= 0 && y >= 0 && x < width && y < height && measured[y * width + x] ? data[y * width + x] : NaN
  // NaN: a cell that is not pooled.
  for (let i = 0; i < logs.length; i++) logs[i] = measured[i] && agree[i] > 1 && even(i) ? Math.log(spread[i]) : NaN
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      if (!(agree[i] >= T.trustedPoints) || Number.isNaN(logs[i])) continue
      const own = logs[i],
        ownError = 1 / (agree[i] - 1)
      let sum = 0,
        free = 0
      for (let yy = Math.max(0, y - 1); yy <= Math.min(height - 1, y + 1); yy++)
        for (let j = yy * width + Math.max(0, x - 1); j <= yy * width + Math.min(width - 1, x + 1); j++) {
          const rougher = logs[j] - own,
            theirs = agree[j] - 1
          if (!(rougher <= 0 || rougher * rougher <= clear * (ownError + 1 / theirs)) && j !== i) continue
          sum += spread[j] * theirs
          free += theirs
        }
      const rise = ((at(x + 1, y) - at(x - 1, y)) / 2) ** 2 + ((at(x, y + 1) - at(x, y - 1)) / 2) ** 2
      // A plane that rises by r across a cell spreads its points by r²/12.
      const slope = rise < steepest ? rise / 12 : 0
      out[i] = (1.2 * Math.max(0, sum / free - slope)) / agree[i]
    }
  }
  return out
}

// A height that its own points settle, drawn to the mean of the 5 × 5 cells around it on the
// same surface by the share of their variance that the scatter of their points explains (the
// local statistics filter of Lee, 1980): all the way on even ground whose relief is below the
// scatter, little where the heights differ by more than it. The variance of 25 cells tells
// little of one of them, so a difference of more than `clearErrors` of its own standard
// errors is no scatter: a cell that far from the height of another does not take it into its
// mean, and one that far from the mean of the others stays as it is. Twice, the second time
// with the `settledScatter` of the scatter that the first leaves. `from`: room for a copy.
function settleHeights(data, scatter, width, height, same, measured, from) {
  const clear = T.clearErrors ** 2,
    sameSquared = same * same
  for (const left of [1, T.settledScatter]) {
    for (let i = 0; i < data.length; i++) from[i] = measured[i] ? data[i] : NaN
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x
        if (!(scatter[i] > 0)) continue
        const v = from[i],
          limit = clear * left * scatter[i]
        // The cells of its surface, itself among them: how many, the sum of their heights
        // above its own, and of the variances that the scatter gives them.
        let all = 0,
          allSum = 0,
          allNoise = 0
        // The same of those no farther than the scatter of its points reaches, with the sum
        // of squares, and how many of them have a scatter.
        let n = 0,
          sum = 0,
          noise = 0,
          squares = 0,
          noisy = 0
        for (let yy = Math.max(0, y - 2); yy <= Math.min(height - 1, y + 2); yy++)
          for (let j = yy * width + Math.max(0, x - 2); j <= yy * width + Math.min(width - 1, x + 2); j++) {
            const d = from[j] - v,
              square = d * d
            if (!(square <= sameSquared)) continue
            all++
            allSum += d
            allNoise += scatter[j]
            if (square > limit) continue
            n++
            sum += d
            squares += square
            noise += scatter[j]
            if (scatter[j] > 0) noisy++
          }
        // Its distance from the mean of the others, against the variance of both.
        const others = all - 1
        if (allSum * allSum > limit * others * others + clear * left * (allNoise - scatter[i])) continue
        // Lee's share, the scatter over the variance n·squares − sum² over n (n − 1), at most 1.
        const spread = noisy * (n * squares - sum * sum),
          explained = left * noise * n * (n - 1)
        data[i] = v + (explained >= spread ? sum / n : ((explained / spread) * sum) / n)
      }
    }
  }
}
