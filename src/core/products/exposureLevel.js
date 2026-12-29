// The exposure level of a mosaic, and of a texture. Pure.
//
// Matching the exposures of a block (colourGains.js) rebuilds the range of its light, which
// is wider than 8 bits hold where the camera changed its exposure with the scene: white
// roofs and dark forest, each well exposed in its own photos, come out washed out and
// black in one product. So the matched mosaic is divided by the level of the gains around
// each spot, the mean log gain of the photos that see it, smoothed over about half of
// a photo's width on the ground: every spot keeps the exposure its own photos gave it,
// while neighbouring photos stay matched, since both sides of a seam are divided by the
// same number. A change of light across the block (cloud shadow, two flights) becomes a
// slow change of brightness, never an edge. Each channel has its own level, so near-white
// surfaces keep the tint of their photos.
//
// A texture takes one level per photo (viewLevels), the mean over the faces it sees: a
// chart is one photo's, and seam levelling takes away what is left between neighbours.

/** The smoothing's Gaussian width, as a share of a photo's width on the ground: wider
 *  comes closer to one exposure for the whole block, and washes out more; narrower keeps
 *  each photo's own more and shows gradients around bright objects. */
export const LEVEL_WIDTH = 0.5
// The field's cells are half that width, and two box blurs of this radius (a variance of
// radius·(radius + 1) / 3 cells each) make its Gaussian.
const BLUR = 2

// The sum of each plane over the box of BLUR cells around each cell.
function boxSum(src, nx, ny) {
  const row = new Float64Array(src.length),
    out = new Float64Array(src.length)
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      let s = 0
      for (let k = Math.max(0, x - BLUR); k <= Math.min(nx - 1, x + BLUR); k++) s += src[y * nx + k]
      row[y * nx + x] = s
    }
  for (let y = 0; y < ny; y++)
    for (let x = 0; x < nx; x++) {
      let s = 0
      for (let k = Math.max(0, y - BLUR); k <= Math.min(ny - 1, y + BLUR); k++) s += row[k * nx + x]
      out[y * nx + x] = s
    }
  return out
}

// Per point, the sum of the log gains of the photos that saw it (3 per point) and their
// count; per photo, its observations. seen: [{ pt, img }].
function pointLevels(seen, gains, points, images) {
  const count = new Uint32Array(images),
    sum = new Float64Array(3 * points),
    views = new Uint32Array(points)
  const logs = Float64Array.from(gains, Math.log)
  for (const { pt, img } of seen)
    for (let o = 0; o < pt.length; o++) {
      const p = pt[o],
        i = img[o]
      count[i]++
      views[p]++
      for (let c = 0; c < 3; c++) sum[3 * p + c] += logs[3 * i + c]
    }
  return { sum, views, count }
}

/** The gains of a texture levelled: each photo's divided by the mean level of the points it
 *  sees (as pointLevels). A photo that saw nothing keeps its gain. → 3 per photo. */
export function levelledGains(obs, gains, points, images) {
  const { sum, views } = pointLevels([obs], gains, points, images)
  const at = new Float64Array(3 * images),
    seen = new Uint32Array(images)
  const { pt, img } = obs
  for (let o = 0; o < pt.length; o++) {
    const p = pt[o],
      i = img[o]
    seen[i]++
    for (let c = 0; c < 3; c++) at[3 * i + c] += sum[3 * p + c] / views[p]
  }
  return Float64Array.from(gains, (g, k) => (seen[(k / 3) | 0] ? g * Math.exp(-at[k] / seen[(k / 3) | 0]) : g))
}

/**
 * The level of a survey's observations.
 *   width, height: the ortho grid, cells
 *   step: the survey lattice's step, cells
 *   col, row: each lattice point's cell
 *   seen: [{ pt, img }] per observation (the clipped ones too: they say who saw the point)
 *   images: the number of photos; gains: 3 per photo
 * → { cell, nx, ny, photoWidth, factors: Float32Array(3·nx·ny) } — what to multiply the
 *   matched linear colour by, per field cell (levelFactors), or null without observations.
 */
export function exposureLevel({ width, height, step, col, row, seen, images, gains }) {
  const points = col.length
  const { sum, views, count } = pointLevels(seen, gains, points, images)
  const widths = Array.from(
    count.filter((n) => n > 0),
    (n) => Math.sqrt(n) * step,
  ).sort((a, b) => a - b)
  if (!widths.length) return null
  // A photo's width on the ground, in cells: the side of the square of its lattice points.
  const photoWidth = widths[widths.length >> 1]
  const cell = Math.max(step, Math.round((photoWidth * LEVEL_WIDTH) / 2))
  const nx = Math.ceil(width / cell),
    ny = Math.ceil(height / cell),
    n = nx * ny
  let weight = new Float64Array(n)
  let planes = [0, 1, 2].map(() => new Float64Array(n))
  for (let p = 0; p < points; p++) {
    if (!views[p]) continue
    const k = Math.floor(row[p] / cell) * nx + Math.floor(col[p] / cell)
    weight[k]++
    for (let c = 0; c < 3; c++) planes[c][k] += sum[3 * p + c] / views[p]
  }
  for (let pass = 0; pass < 2; pass++) {
    weight = boxSum(weight, nx, ny)
    planes = planes.map((plane) => boxSum(plane, nx, ny))
  }
  const logLevel = new Float64Array(3 * n)
  const known = new Uint8Array(n)
  let queue = []
  for (let k = 0; k < n; k++) {
    if (!(weight[k] > 0)) continue
    known[k] = 1
    queue.push(k)
    for (let c = 0; c < 3; c++) logLevel[3 * k + c] = planes[c][k] / weight[k]
  }
  // Cells beyond the reach of any point take the level of the nearest ones, ring by ring.
  while (queue.length) {
    const next = []
    for (const k of queue) {
      const x = k % nx
      for (const j of [x > 0 ? k - 1 : -1, x < nx - 1 ? k + 1 : -1, k - nx, k + nx]) {
        if (j < 0 || j >= n || known[j]) continue
        known[j] = 1
        next.push(j)
        for (let c = 0; c < 3; c++) logLevel[3 * j + c] = logLevel[3 * k + c]
      }
    }
    queue = next
  }
  return { cell, nx, ny, photoWidth, factors: Float32Array.from(logLevel, (v) => Math.exp(-v)) }
}

// The field cells beside grid cell `at` along one axis, and the share of the second.
function between(at, cell, n) {
  const f = Math.min(n - 1, Math.max(0, (at + 0.5) / cell - 0.5))
  const a = Math.floor(f)
  return [a, Math.min(n - 1, a + 1), f - a]
}

/** The three factors of `level` at grid cell (col, row), into `out`: bilinear. */
export function levelFactors(level, col, row, out) {
  const { cell, nx, ny, factors } = level
  const [x0, x1, tx] = between(col, cell, nx),
    [y0, y1, ty] = between(row, cell, ny)
  for (let c = 0; c < 3; c++) {
    const top = factors[3 * (y0 * nx + x0) + c] * (1 - tx) + factors[3 * (y0 * nx + x1) + c] * tx
    const bottom = factors[3 * (y1 * nx + x0) + c] * (1 - tx) + factors[3 * (y1 * nx + x1) + c] * tx
    out[c] = top * (1 - ty) + bottom * ty
  }
  return out
}

/** Divide the matched linear colours of a window of the grid (4 per cell, the first three
 *  the colour; its first cell is (col0, row0)) by the level around each. */
export function levelWindow(colours, level, col0, row0, width, height) {
  const { cell, nx, ny, factors } = level
  const xs = Array.from({ length: width }, (_, x) => between(col0 + x, cell, nx))
  const line = new Float64Array(3 * nx)
  for (let y = 0; y < height; y++) {
    const [y0, y1, ty] = between(row0 + y, cell, ny)
    for (let k = 0; k < 3 * nx; k++) line[k] = factors[3 * y0 * nx + k] * (1 - ty) + factors[3 * y1 * nx + k] * ty
    for (let x = 0, o = 4 * y * width; x < width; x++, o += 4) {
      const [a, b, t] = xs[x]
      for (let c = 0; c < 3; c++) colours[o + c] *= line[3 * a + c] * (1 - t) + line[3 * b + c] * t
    }
  }
}
