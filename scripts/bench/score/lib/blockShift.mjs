// How far the content of one raster lies from the same content in another, in cells of
// the reference's grid: blocks at seeded places, a normalised cross-correlation search for
// the whole cells, then a least-squares fit of the shift (with one gain and offset) for the
// part of a cell. A block that cannot say (empty cells, no texture in two directions, a
// poor correlation, the edge of the search) is counted by reason, never given a number.

import { seededRandom } from '../../../../src/core/features/retrieval.js'
import { solveLinear } from '../../../../src/core/linearSolve.js'
import { assertSameCrs, cubicSlopes, cubicWeights, resample } from './raster.mjs'
import { summary } from './stats.mjs'

const REASONS = ['noData', 'flat', 'weak', 'atLimit', 'diverged']

/** The margin of the test window around a block: the search, the fit's reach, made even. */
export const blockMargin = (search) => search + 3 + ((search + 3) & 1)

function half(a, size) {
  const n = size >> 1
  const out = new Float32Array(n * n)
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const i = 2 * r * size + 2 * c
      out[r * n + c] = (a[i] + a[i + 1] + a[i + size] + a[i + size + 1]) / 4
    }
  return out
}

// The correlation of `ref` (n × n) with the window of `mov` (m × m) at (x, y).
function ncc(ref, n, mov, m, x, y) {
  let sr = 0,
    sm = 0,
    srr = 0,
    smm = 0,
    srm = 0
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const a = ref[r * n + c],
        b = mov[(y + r) * m + x + c]
      sr += a
      sm += b
      srr += a * a
      smm += b * b
      srm += a * b
    }
  const k = n * n
  const va = srr - (sr * sr) / k,
    vb = smm - (sm * sm) / k
  return va > 0 && vb > 0 ? (srm - (sr * sm) / k) / Math.sqrt(va * vb) : -1
}

function best(ref, n, mov, m, origin, cx, cy, reach, limit) {
  let found = { score: -Infinity, x: 0, y: 0 }
  for (let y = Math.max(-limit, cy - reach); y <= Math.min(limit, cy + reach); y++)
    for (let x = Math.max(-limit, cx - reach); x <= Math.min(limit, cx + reach); x++) {
      const score = ncc(ref, n, mov, m, origin + x, origin + y)
      if (score > found.score) found = { score, x, y }
    }
  return found
}

// Whether the block has structure in two directions: a flat block or a single straight
// edge leaves a shift along it unknown.
function textured(ref, n, minStd) {
  let s = 0,
    ss = 0
  for (const v of ref) {
    s += v
    ss += v * v
  }
  const variance = ss / ref.length - (s / ref.length) ** 2
  if (!(variance > minStd * minStd)) return false
  let xx = 0,
    xy = 0,
    yy = 0
  for (let r = 1; r < n - 1; r++)
    for (let c = 1; c < n - 1; c++) {
      const gx = (ref[r * n + c + 1] - ref[r * n + c - 1]) / 2
      const gy = (ref[(r + 1) * n + c] - ref[(r - 1) * n + c]) / 2
      xx += gx * gx
      xy += gx * gy
      yy += gy * gy
    }
  const mean = (xx + yy) / 2,
    spread = Math.hypot((xx - yy) / 2, xy)
  return mean - spread > 0.03 * (mean + spread)
}

// Gauss-Newton on mov(cell + d) = gain · ref(cell) + offset, `mov` read by cubic
// interpolation with its own slopes.
function refine(ref, n, mov, m, origin, start) {
  let [dx, dy] = [start.x, start.y]
  let sr = 0,
    sm = 0,
    srr = 0,
    smm = 0
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const a = ref[r * n + c],
        b = mov[(origin + dy + r) * m + origin + dx + c]
      sr += a
      sm += b
      srr += a * a
      smm += b * b
    }
  const k = n * n
  let gain = Math.sqrt((smm - (sm * sm) / k) / (srr - (sr * sr) / k))
  let offset = sm / k - (gain * sr) / k
  const J = [0, 0, 0, 0]
  for (let it = 0; it < 25; it++) {
    const xi = Math.floor(dx),
      yi = Math.floor(dy)
    const wx = cubicWeights(dx - xi),
      wy = cubicWeights(dy - yi),
      sx = cubicSlopes(dx - xi),
      sy = cubicSlopes(dy - yi)
    const A = Array.from({ length: 4 }, () => [0, 0, 0, 0]),
      b = [0, 0, 0, 0]
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) {
        let v = 0,
          gx = 0,
          gy = 0
        const at = (origin + yi - 1 + r) * m + origin + xi - 1 + c
        for (let j = 0; j < 4; j++) {
          let row = 0,
            slope = 0
          for (let i = 0; i < 4; i++) {
            const p = mov[at + j * m + i]
            row += wx[i] * p
            slope += sx[i] * p
          }
          v += wy[j] * row
          gx += wy[j] * slope
          gy += sy[j] * row
        }
        const a = ref[r * n + c]
        const e = v - gain * a - offset
        J[0] = gx
        J[1] = gy
        J[2] = -a
        J[3] = -1
        for (let i = 0; i < 4; i++) {
          b[i] -= J[i] * e
          for (let j = i; j < 4; j++) A[i][j] += J[i] * J[j]
        }
      }
    for (let i = 1; i < 4; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i]
    const step = solveLinear(A, b)
    if (!step) return null
    dx += step[0]
    dy += step[1]
    gain += step[2]
    offset += step[3]
    if (Math.abs(dx - start.x) > 1.5 || Math.abs(dy - start.y) > 1.5) return null
    if (Math.abs(step[0]) < 1e-4 && Math.abs(step[1]) < 1e-4) break
  }
  return { dx, dy }
}

/**
 * The shift d with mov(cell + d) ≈ ref(cell). `ref` is size × size; `mov` is the window
 * with blockMargin(search) cells around it. NaN marks an empty cell.
 * → { dx, dy, ncc } (x east, y down) or { why }
 */
export function matchBlock(ref, mov, size, search, { minStd = 0, minNcc = 0.6 } = {}) {
  const margin = blockMargin(search),
    m = size + 2 * margin
  if (ref.some(Number.isNaN) || mov.some(Number.isNaN)) return { why: 'noData' }
  if (!textured(ref, size, minStd)) return { why: 'flat' }
  const coarseSearch = Math.ceil(search / 2)
  const coarse = best(half(ref, size), size >> 1, half(mov, m), m >> 1, margin >> 1, 0, 0, coarseSearch, coarseSearch)
  const fine = best(ref, size, mov, m, margin, 2 * coarse.x, 2 * coarse.y, 2, search)
  if (Math.abs(fine.x) >= search || Math.abs(fine.y) >= search) return { why: 'atLimit' }
  if (!(fine.score >= minNcc)) return { why: 'weak' }
  const d = refine(ref, size, mov, m, margin, fine)
  return d ? { ...d, ncc: fine.score } : { why: 'diverged' }
}

/** Up to `count` of `items`, chosen by the seed, in their own order. */
export function seededPick(items, count, seed) {
  if (items.length <= count) return items
  const rand = seededRandom(seed)
  const index = items.map((_, i) => i)
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(rand() * (index.length - i))
    ;[index[i], index[j]] = [index[j], index[i]]
  }
  return index
    .slice(0, count)
    .sort((a, b) => a - b)
    .map((i) => items[i])
}

// The blocks of the reference's grid whose search window lies inside every test raster.
function candidates(reference, tests, size, margin) {
  let [left, right, top, bottom] = [-Infinity, Infinity, Infinity, -Infinity]
  for (const t of tests) {
    assertSameCrs(reference, t)
    left = Math.max(left, t.x0)
    right = Math.min(right, t.x0 + t.width * t.dx)
    top = Math.min(top, t.y0)
    bottom = Math.max(bottom, t.y0 - t.height * t.dy)
  }
  const { x0, y0, dx, dy, width, height } = reference
  if (Math.max(left, x0) >= Math.min(right, x0 + width * dx) || Math.max(bottom, y0 - height * dy) >= Math.min(top, y0))
    throw new Error('no overlap between the rasters')
  const c0 = Math.max(0, Math.ceil((left - x0) / dx - 1e-9) + margin),
    c1 = Math.min(width, Math.floor((right - x0) / dx + 1e-9) - margin),
    r0 = Math.max(0, Math.ceil((y0 - top) / dy - 1e-9) + margin),
    r1 = Math.min(height, Math.floor((y0 - bottom) / dy + 1e-9) - margin)
  const out = []
  for (let row = r0; row + size <= r1; row += size)
    for (let col = c0; col + size <= c1; col += size) out.push({ col, row })
  if (!out.length)
    throw new Error(`the overlap is smaller than one block of ${size} cells and its margin of ${margin} cells`)
  return out
}

/**
 * The shift of each test raster against the reference, over blocks that every test can
 * answer, so two tests are compared on the same ground.
 * → { blocks: {sampled, used, rejected}, results: name → { p50, p95, … } in cells }
 */
export async function blockShifts(
  reference,
  tests,
  { size = 64, search = 16, blocks = 3000, seed = 1, channel = 'luma', minStd, minNcc, minBlocks = 5 } = {},
) {
  if (size % 2) throw new Error('the block size must be even')
  const names = Object.keys(tests)
  const margin = blockMargin(search),
    m = size + 2 * margin
  const all = candidates(reference, Object.values(tests), size, margin)
  // Read in bands of the raster, so a tile is decoded once.
  const band = (b) => Math.floor(b.row / 1024) * 1e9 + Math.floor(b.col / 1024)
  const picked = seededPick(all, blocks, seed).sort((a, b) => band(a) - band(b) || a.row - b.row || a.col - b.col)
  const rejected = Object.fromEntries(REASONS.map((r) => [r, 0]))
  const found = Object.fromEntries(names.map((n) => [n, []]))
  for (const { col, row } of picked) {
    const ref = await resample(reference, reference, col, row, size, size, { channel, kind: 'bilinear' })
    const here = []
    let why = ref.some(Number.isNaN) ? 'noData' : null
    for (const name of names) {
      if (why) break
      const mov = await resample(tests[name], reference, col - margin, row - margin, m, m, { channel })
      const d = matchBlock(ref, mov, size, search, { minStd, minNcc })
      if (d.why) why = d.why
      else here.push(d)
    }
    if (why) rejected[why]++
    else names.forEach((n, i) => found[n].push({ col, row, ...here[i] }))
  }
  const used = found[names[0]].length
  if (used < minBlocks)
    throw new Error(
      `only ${used} of ${picked.length} blocks can be matched (${REASONS.map((r) => `${r} ${rejected[r]}`).join(', ')})`,
    )
  return {
    blocks: { size, search, sampled: picked.length, used, rejected },
    results: Object.fromEntries(names.map((n) => [n, shiftSummary(found[n])])),
  }
}

/** p50 and p95 of the length of the shifts, and their middle vector, in cells. */
export function shiftSummary(shifts) {
  const length = summary(shifts.map((s) => Math.hypot(s.dx, s.dy)))
  const east = summary(shifts.map((s) => s.dx)),
    north = summary(shifts.map((s) => -s.dy))
  return {
    p50: length.p50,
    p95: length.p95,
    medianEast: east.p50,
    medianNorth: north.p50,
    meanEast: east.mean,
    meanNorth: north.mean,
  }
}
