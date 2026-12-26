// What is in a product, in a few numbers and small pictures that two runs can be compared
// by when their bytes may differ: heights and colours on a coarse grid of the ground, small
// patches of an orthophoto at its own cell size (which show a shift), the colours and the
// sharpness of a texture. Everything is placed by world coordinates, never by the cells of
// one product: a product with another extent still compares cell by cell.
// Plain data in: the bench page reads the products, the regression gate compares.

import { median, quantile } from '../../src/core/stats.js'

const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b

/** A length near `extent / parts` that near-equal extents share: a power of two. */
export const coarseStep = (extent, parts) => 2 ** Math.round(Math.log2(extent / parts))

/** A cell size that near-equal cell sizes share: two significant digits. */
export const sharedCell = (size) => Number(size.toPrecision(2))

// ── the coarse grid ──

/**
 * Weighted means on a grid of the ground whose cells lie on multiples of `step`.
 * @param {{ bounds: [number, number, number, number], channels?: number, parts?: number }} o
 * `bounds`: minX, minY, maxX, maxY
 */
export function createGroundGrid({ bounds: [minX, minY, maxX, maxY], channels = 1, parts = 24 }) {
  const step = coarseStep(Math.max(maxX - minX, maxY - minY), parts)
  const x0 = Math.floor(minX / step),
    y0 = Math.floor(minY / step)
  const cols = Math.floor(maxX / step) - x0 + 1,
    rows = Math.floor(maxY / step) - y0 + 1
  const sums = new Float64Array(cols * rows * channels),
    weights = new Float64Array(cols * rows)
  return {
    step,
    /** Add a value (its `channels` numbers from `values[at]` on) at a place, with a weight. */
    add(x, y, values, at = 0, weight = 1) {
      const c = Math.floor(x / step) - x0,
        r = Math.floor(y / step) - y0
      if (!(c >= 0 && c < cols && r >= 0 && r < rows)) return
      const k = r * cols + c
      weights[k] += weight
      for (let i = 0; i < channels; i++) sums[k * channels + i] += weight * values[at + i]
    },
    /** `full`: the weight of a full cell. One less than half full is empty: its mean is its rim's. */
    finish({ full, decimals }) {
      const values = Array.from(sums, (sum, i) => {
        const w = weights[Math.floor(i / channels)]
        return w > 0 && w >= full / 2 ? String(Number((sum / w).toFixed(decimals))) : '-'
      })
      return { step, x0, y0, cols, rows, channels, values: values.join(' ') }
    },
  }
}

/**
 * How far a grid is from the baseline's, over the cells both have.
 * @returns {{ error: string } | { cells: number, missing: number, bias: number[], p95: number }}
 * `missing`: the share of the baseline's cells that are empty now; `bias`: the mean
 * difference per channel; `p95`: of the largest difference of a cell's channels
 */
export function compareGrids(base, now) {
  if (now?.step !== base.step || now.channels !== base.channels)
    return { error: `its grid cells are ${now?.step ?? 'none'}, not ${base.step}` }
  const read = (g) => g.values.split(' ').map((v) => (v === '-' ? NaN : Number(v)))
  const a = read(base),
    b = read(now),
    n = base.channels
  const bias = new Array(n).fill(0),
    largest = []
  let cells = 0
  for (let r = 0; r < base.rows; r++)
    for (let c = 0; c < base.cols; c++) {
      const i = (r * base.cols + c) * n
      if (Number.isNaN(a[i])) continue
      cells++
      const nc = c + base.x0 - now.x0,
        nr = r + base.y0 - now.y0
      const j = (nr * now.cols + nc) * n
      if (nc < 0 || nc >= now.cols || nr < 0 || nr >= now.rows || Number.isNaN(b[j])) continue
      let most = 0
      for (let k = 0; k < n; k++) {
        const d = b[j + k] - a[i + k]
        bias[k] += d
        most = Math.max(most, Math.abs(d))
      }
      largest.push(most)
    }
  if (!largest.length) return { error: 'it shares no grid cell' }
  return {
    cells,
    missing: 1 - largest.length / cells,
    bias: bias.map((v) => v / largest.length),
    p95: quantile(largest, 0.95),
  }
}

// ── heights ──

const HEIGHT_SAMPLES = 2_000_000

/**
 * The heights of a DEM: their mean, the median of their distance to their median (over an
 * even sample), and the coarse grid. `addRows(y, values)` takes whole rows from row `y` on;
 * a cell without a height is not finite or `noData`.
 */
export function createHeightContent({ width, height, gsd, originX, originY, noData = null }) {
  const grid = createGroundGrid({ bounds: [originX, originY - height * gsd, originX + width * gsd, originY] })
  const stride = Math.max(1, Math.ceil((width * height) / HEIGHT_SAMPLES))
  const sample = []
  let covered = 0,
    sum = 0
  return {
    addRows(y, values) {
      for (let i = 0; i < values.length; i++) {
        const z = values[i]
        if (!Number.isFinite(z) || z === noData) continue
        const cell = y * width + i
        const col = cell % width
        grid.add(originX + (col + 0.5) * gsd, originY - ((cell - col) / width + 0.5) * gsd, values, i)
        if (covered % stride === 0) sample.push(z)
        covered++
        sum += z
      }
    },
    finish() {
      if (!covered) return { covered }
      const middle = median(sample)
      return {
        covered,
        heightMean: sum / covered,
        heightMad: median(sample.map((z) => Math.abs(z - middle))),
        heights: grid.finish({ full: (grid.step / gsd) ** 2, decimals: 3 }),
      }
    },
  }
}

// ── the orthophoto ──

/** A patch: this many cells a side; its inner part is looked for this many cells around. */
const PATCH = 32
const REACH = 6
/** A patch flatter than this (standard deviation, grey levels) shows no shift and is left out. */
const FLAT = 3

const toText = (bytes) => btoa(String.fromCharCode(...bytes))
const fromText = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))

/**
 * The colours of an orthophoto: the coarse grid, and grey patches at (nearly) its own cell
 * size at fixed places of the ground. `addRows(y, bytes)` takes whole rows of interleaved
 * samples; with four samples the last is the alpha, 0 where there is no colour.
 */
export function createOrthoContent({ width, height, gsd, originX, originY, samples }) {
  const bounds = [originX, originY - height * gsd, originX + width * gsd, originY]
  const grid = createGroundGrid({ bounds, channels: 3 })
  const cell = sharedCell(gsd)
  const pitch = coarseStep(Math.max(width, height) * gsd, 10)
  // The rows each patch needs, kept as they pass.
  const patches = []
  for (let i = Math.floor(bounds[0] / pitch); i <= bounds[2] / pitch; i++)
    for (let j = Math.floor(bounds[1] / pitch); j <= bounds[3] / pitch; j++) {
      const left = ((i + 0.5) * pitch - (PATCH / 2) * cell - originX) / gsd,
        top = (originY - (j + 0.5) * pitch - (PATCH / 2) * cell) / gsd
      const from = [Math.floor(left) - 1, Math.floor(top) - 1]
      const size = Math.ceil((PATCH * cell) / gsd) + 3
      if (from[0] < 0 || from[1] < 0 || from[0] + size > width || from[1] + size > height) continue
      patches.push({ key: `${i},${j}`, left, top, from, size, grey: new Float32Array(size * size).fill(NaN) })
    }
  return {
    addRows(y, bytes) {
      const rows = bytes.length / (width * samples)
      for (let r = 0; r < rows; r++) {
        const wy = originY - (y + r + 0.5) * gsd
        for (let c = 0; c < width; c++) {
          const o = (r * width + c) * samples
          if (samples === 4 && bytes[o + 3] === 0) continue
          grid.add(originX + (c + 0.5) * gsd, wy, bytes, o)
        }
      }
      for (const p of patches)
        for (let r = Math.max(0, p.from[1] - y); r < Math.min(rows, p.from[1] + p.size - y); r++)
          for (let c = 0; c < p.size; c++) {
            const o = (r * width + p.from[0] + c) * samples
            if (samples === 4 && bytes[o + 3] === 0) continue
            p.grey[(y + r - p.from[1]) * p.size + c] = luma(bytes[o], bytes[o + 1], bytes[o + 2])
          }
    },
    finish() {
      const at = {}
      for (const p of patches) {
        const out = new Uint8Array(PATCH * PATCH)
        let whole = true
        for (let r = 0; r < PATCH && whole; r++)
          for (let c = 0; c < PATCH; c++) {
            const x = p.left + ((c + 0.5) * cell) / gsd - 0.5 - p.from[0],
              y = p.top + ((r + 0.5) * cell) / gsd - 0.5 - p.from[1]
            const v = bilinear(p.grey, p.size, x, y)
            if (Number.isNaN(v)) {
              whole = false
              break
            }
            out[r * PATCH + c] = Math.round(v)
          }
        if (whole && deviation(out) >= FLAT) at[p.key] = toText(out)
      }
      return {
        colours: grid.finish({ full: (grid.step / gsd) ** 2, decimals: 1 }),
        patches: { cell, pitch, at },
      }
    },
  }
}

function bilinear(a, size, x, y) {
  const c = Math.floor(x),
    r = Math.floor(y),
    fx = x - c,
    fy = y - r,
    k = r * size + c
  return (1 - fy) * ((1 - fx) * a[k] + fx * a[k + 1]) + fy * ((1 - fx) * a[k + size] + fx * a[k + size + 1])
}

// Normalised correlation of the inner part of `a` with `b` moved by (dx, dy).
function correlation(a, b, dx, dy) {
  let n = 0,
    sa = 0,
    sb = 0,
    saa = 0,
    sbb = 0,
    sab = 0
  for (let r = REACH; r < PATCH - REACH; r++)
    for (let c = REACH; c < PATCH - REACH; c++) {
      const u = a[r * PATCH + c],
        v = b[(r + dy) * PATCH + c + dx]
      n++
      sa += u
      sb += v
      saa += u * u
      sbb += v * v
      sab += u * v
    }
  const va = saa - (sa * sa) / n,
    vb = sbb - (sb * sb) / n
  return va > 0 && vb > 0 ? (sab - (sa * sb) / n) / Math.sqrt(va * vb) : 0
}

// The top of the parabola through three correlations around the best one, in cells.
const peak = (before, best, after) => {
  const bend = before - 2 * best + after
  return bend < 0 ? (0.5 * (before - after)) / bend : 0
}

const deviation = (a) => {
  const mean = a.reduce((s, v) => s + v, 0) / a.length
  return Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / a.length)
}

/**
 * Where the baseline's patches are found in another orthophoto.
 * @returns {{ error: string } | { patches: number, lost: number, shift: number | null }}
 * `lost`: the share that is not found within reach (or not covered); `shift`: the median
 * distance of the others from their place, in cells
 */
export function comparePatches(base, now) {
  if (now?.cell !== base.cell || now.pitch !== base.pitch)
    return { error: `its patches have cells of ${now?.cell ?? 'none'}, not ${base.cell}` }
  let patches = 0
  const shifts = []
  for (const [key, text] of Object.entries(base.at)) {
    const a = fromText(text)
    patches++
    if (!now.at[key]) continue
    const b = fromText(now.at[key])
    let best = { r: -1 }
    for (let dy = -REACH; dy <= REACH; dy++)
      for (let dx = -REACH; dx <= REACH; dx++) {
        const r = correlation(a, b, dx, dy)
        if (r > best.r) best = { r, dx, dy }
      }
    // At the rim of the search the true place may lie outside it.
    if (best.r < 0.6 || Math.abs(best.dx) === REACH || Math.abs(best.dy) === REACH) continue
    const { dx, dy, r } = best
    shifts.push(
      Math.hypot(
        dx + peak(correlation(a, b, dx - 1, dy), r, correlation(a, b, dx + 1, dy)),
        dy + peak(correlation(a, b, dx, dy - 1), r, correlation(a, b, dx, dy + 1)),
      ),
    )
  }
  if (!patches) return { error: 'the baseline has no patch' }
  return { patches, lost: 1 - shifts.length / patches, shift: shifts.length ? median(shifts) : null }
}

// ── the texture ──

/**
 * The colours of a textured mesh as they lie on it: each triangle's colour at its middle,
 * by its area, on the coarse grid (seen from above), and the mean change of grey from one
 * texel to the next there. The layout of the atlas does not count. `addPage(page, pixels)`
 * takes a decoded page ({ width, height, data: RGBA }); `place`: a vertex's coordinates to
 * the ground's.
 */
export function createTextureContent({ pos, idx, uv, groups }, place = (p) => p) {
  const vertex = (v) => place([pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]])
  const bounds = [Infinity, Infinity, -Infinity, -Infinity]
  for (let v = 0; v < pos.length / 3; v++) {
    const [x, y] = vertex(v)
    bounds[0] = Math.min(bounds[0], x)
    bounds[1] = Math.min(bounds[1], y)
    bounds[2] = Math.max(bounds[2], x)
    bounds[3] = Math.max(bounds[3], y)
  }
  const grid = createGroundGrid({ bounds, channels: 3 })
  let total = 0,
    change = 0
  return {
    addPage(page, { width, height, data }) {
      const grey = (x, y) => {
        const o = 4 * (Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x)))
        return luma(data[o], data[o + 1], data[o + 2])
      }
      for (const g of groups) {
        if (g.page !== page) continue
        for (let f = g.start; f < g.start + g.count; f++) {
          const [a, b, c] = [idx[3 * f], idx[3 * f + 1], idx[3 * f + 2]]
          const [p, q, r] = [vertex(a), vertex(b), vertex(c)]
          const u = q.map((v, i) => v - p[i]),
            w = r.map((v, i) => v - p[i])
          const area = Math.hypot(u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]) / 2
          const x = Math.floor(((uv[2 * a] + uv[2 * b] + uv[2 * c]) / 3) * width),
            y = Math.floor(((uv[2 * a + 1] + uv[2 * b + 1] + uv[2 * c + 1]) / 3) * height)
          const o = 4 * (Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x)))
          grid.add((p[0] + q[0] + r[0]) / 3, (p[1] + q[1] + r[1]) / 3, data, o, area)
          total += area
          change += (area * (Math.abs(grey(x + 1, y) - grey(x - 1, y)) + Math.abs(grey(x, y + 1) - grey(x, y - 1)))) / 4
        }
      }
    },
    finish() {
      if (!total) return {}
      return { sharpness: change / total, colours: grid.finish({ full: grid.step ** 2, decimals: 1 }) }
    },
  }
}
