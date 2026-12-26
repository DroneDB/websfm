// How far the content of one raster lies from the same content in another, in cells of
// the reference's grid: blocks at seeded places, a normalised cross-correlation search for
// the whole cells, then a least-squares fit of the shift (with one gain and offset) for the
// part of a cell. A block that cannot say (empty cells, no texture in two directions, a
// poor correlation, the edge of the search) is counted by reason, never given a number: a
// raster further off than the search shows in `atLimit` and in its share of matched blocks.

import { seededRandom } from '../../../../src/core/features/retrieval.js'
import { solveLinear } from '../../../../src/core/linearSolve.js'
import { assertSameCrs, cubicSlopes, cubicWeights, resample } from './raster.mjs'
import { summary } from './stats.mjs'

// What a block of the reference and one of a test can lack.
const REFERENCE_REASONS = ['noData', 'flat']
const TEST_REASONS = ['noData', 'weak', 'atLimit', 'diverged']
const counts = (reasons) => Object.fromEntries(reasons.map((r) => [r, 0]))
const listed = (o) =>
  Object.entries(o)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ')

/** Two shares of cells or of a surface further apart than this many points are not one comparison. */
export const MAX_SHARE_DIFFERENCE_PCT = 0.5

/**
 * Whether the results of two runs answer for the same part of the reference: what a run has
 * nothing for is left out of its figures, so a run could gain by missing the hard parts.
 *   shares  run → { share: points of a hundred, null where the run does not tell }, of cells or
 *           of a surface: thousands of them, so 0.5 points is a real difference.
 *   blocks  { total, only: run → how many blocks that run alone matches }. Of two equal runs
 *           each block that one matches alone is as likely the other's, so the two numbers
 *           differ by chance by sqrt(a + b): a difference counts from twice that, and from
 *           0.5 % of the blocks.
 * → {} for one run, else { comparable }, with `reason` and `smaller` (the run or runs that
 *   answer for less) when they do not
 */
export function comparison(shares, blocks = null) {
  const runs = Object.keys(shares)
  if (runs.length < 2) return {}
  const names = [...new Set(runs.flatMap((r) => Object.keys(shares[r])))]
  if (!names.length && !blocks)
    return { comparable: false, reason: 'the results have no share to compare', smaller: null }
  const reasons = [],
    smaller = new Set()
  for (const name of names) {
    const of = runs.map((r) => shares[r][name])
    const told = of.map((v) => (Number.isFinite(v) ? v : -Infinity))
    const least = Math.min(...told)
    if (least > -Infinity && Math.max(...told) - least <= MAX_SHARE_DIFFERENCE_PCT) continue
    reasons.push(
      `${name} is ${runs.map((r, i) => `${told[i] > -Infinity ? of[i].toFixed(2) : 'not known'} for ${r}`).join(' and ')}`,
    )
    if (Math.max(...told) > least) smaller.add(runs[told.indexOf(least)])
  }
  if (blocks) {
    const [a, b] = runs.map((r) => blocks.only[r])
    if (Math.abs(a - b) > Math.max((MAX_SHARE_DIFFERENCE_PCT / 100) * blocks.total, 2 * Math.sqrt(a + b))) {
      reasons.push(`of ${blocks.total} blocks ${a} are matched by ${runs[0]} alone and ${b} by ${runs[1]} alone`)
      smaller.add(runs[a < b ? 0 : 1])
    }
  }
  return reasons.length
    ? { comparable: false, reason: reasons.join('; '), smaller: [...smaller].join(' and ') || null }
    : { comparable: true }
}

/** How many blocks each run alone matched: run → count. `matched`: a block → run → whether. */
export const matchedAlone = (runs, matched) =>
  Object.fromEntries(
    runs.map((r) => [r, matched.filter((of) => of[r] && runs.every((other) => other === r || !of[other])).length]),
  )

/** The margin of the test window around a block: the search, the fit's reach, made even. */
export const blockMargin = (search) => search + 3 + ((search + 3) & 1)

// The mean of the cells that are there; empty (NaN) where none is.
function half(a, size) {
  const n = size >> 1
  const out = new Float32Array(n * n)
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const i = 2 * r * size + 2 * c
      let k = 0,
        s = 0
      for (const v of [a[i], a[i + 1], a[i + size], a[i + size + 1]]) {
        if (v !== v) continue
        k++
        s += v
      }
      out[r * n + c] = s / k
    }
  return out
}

// The correlation of `ref` (n × n) with the window of `mov` (m × m) at (x, y), over the
// cells `mov` has: −∞ when those are less than `minShare` of the block, −1 when it is flat.
function ncc(ref, n, mov, m, x, y, minShare) {
  let k = 0,
    sr = 0,
    sm = 0,
    srr = 0,
    smm = 0,
    srm = 0
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const a = ref[r * n + c],
        b = mov[(y + r) * m + x + c]
      if (b !== b) continue
      k++
      sr += a
      sm += b
      srr += a * a
      smm += b * b
      srm += a * b
    }
  if (k < minShare * n * n) return -Infinity
  const va = srr - (sr * sr) / k,
    vb = smm - (sm * sm) / k
  return va > 0 && vb > 0 ? (srm - (sr * sm) / k) / Math.sqrt(va * vb) : -1
}

function best(ref, n, mov, m, origin, cx, cy, reach, limit, minShare) {
  let found = { score: -Infinity, x: 0, y: 0 }
  for (let y = Math.max(-limit, cy - reach); y <= Math.min(limit, cy + reach); y++)
    for (let x = Math.max(-limit, cx - reach); x <= Math.min(limit, cx + reach); x++) {
      const score = ncc(ref, n, mov, m, origin + x, origin + y, minShare)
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

/** Why no other raster can be matched to this block of the reference, or null. */
const unusable = (ref, size, minStd) =>
  ref.some(Number.isNaN) ? 'noData' : textured(ref, size, minStd ?? 0) ? null : 'flat'

// `mov` with each empty cell given the mean of the cells around it, for the outer samples of
// the cubic interpolation, which weigh little.
function filled(mov, m) {
  if (!mov.some(Number.isNaN)) return mov
  const out = mov.slice()
  for (let r = 0; r < m; r++)
    for (let c = 0; c < m; c++) {
      if (!Number.isNaN(mov[r * m + c])) continue
      let k = 0,
        s = 0
      for (let j = Math.max(0, r - 1); j <= Math.min(m - 1, r + 1); j++)
        for (let i = Math.max(0, c - 1); i <= Math.min(m - 1, c + 1); i++) {
          const v = mov[j * m + i]
          if (v !== v) continue
          k++
          s += v
        }
      out[r * m + c] = s / k
    }
  return out
}

// The least share of a block that the fit of a part of a cell rests on.
const MIN_READ = 0.1

// Gauss-Newton on mov(cell + d) = gain · ref(cell) + offset, `mov` read by cubic
// interpolation with its own slopes, over the cells it has. Null when they are too few, or
// when the shift leaves the whole cells it starts from.
function refine(ref, n, mov, m, origin, start) {
  const whole = filled(mov, m)
  let [dx, dy] = [start.x, start.y]
  let k = 0,
    sr = 0,
    sm = 0,
    srr = 0,
    smm = 0
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      const a = ref[r * n + c],
        b = mov[(origin + dy + r) * m + origin + dx + c]
      if (b !== b) continue
      k++
      sr += a
      sm += b
      srr += a * a
      smm += b * b
    }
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
    let read = 0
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
            const p = whole[at + j * m + i]
            row += wx[i] * p
            slope += sx[i] * p
          }
          v += wy[j] * row
          gx += wy[j] * slope
          gy += sy[j] * row
        }
        // The four cells around the place, which carry the value, are the raster's own.
        const own = mov[at + m + 1] + mov[at + m + 2] + mov[at + 2 * m + 1] + mov[at + 2 * m + 2]
        if (v !== v || own !== own) continue
        read++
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
    if (read < MIN_READ * n * n) return null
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
 * with blockMargin(search) cells around it. NaN marks an empty cell: `ref` has none, and
 * of `mov` at least `minShare` of the cells are there (all of them by default).
 * → { dx, dy, ncc } (x east, y down) or { why }
 */
export function matchBlock(ref, mov, size, search, { minStd = 0, minNcc = 0.6, minShare = 1 } = {}) {
  const margin = blockMargin(search),
    m = size + 2 * margin
  const why = unusable(ref, size, minStd)
  if (why) return { why }
  let present = 0
  for (const v of mov) if (v === v) present++
  if (present < minShare * mov.length) return { why: 'noData' }
  const coarseSearch = Math.ceil(search / 2)
  const coarse = best(
    half(ref, size),
    size >> 1,
    half(mov, m),
    m >> 1,
    margin >> 1,
    0,
    0,
    coarseSearch,
    coarseSearch,
    minShare,
  )
  // No place of the search has enough cells, or the window has no texture at all.
  if (!(coarse.score > -1)) return { why: coarse.score === -1 ? 'weak' : 'noData' }
  const fine = best(ref, size, mov, m, margin, 2 * coarse.x, 2 * coarse.y, 2, search, minShare)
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

// The blocks of the reference's grid, one search margin inside it: which they are does not
// depend on the test rasters.
function referenceBlocks({ width, height }, size, margin) {
  const out = []
  for (let row = margin; row + size + margin <= height; row += size)
    for (let col = margin; col + size + margin <= width; col += size) out.push({ col, row })
  if (!out.length)
    throw new Error(`the reference is smaller than one block of ${size} cells and its margin of ${margin} cells`)
  return out
}

function assertOverlap(a, b) {
  assertSameCrs(a, b)
  const apart = (a0, a1, b0, b1) => Math.max(a0, b0) >= Math.min(a1, b1)
  if (
    apart(a.x0, a.x0 + a.width * a.dx, b.x0, b.x0 + b.width * b.dx) ||
    apart(a.y0 - a.height * a.dy, a.y0, b.y0 - b.height * b.dy, b.y0)
  )
    throw new Error('no overlap between the rasters')
}

/**
 * The shift of each test raster against the reference. Every test is tried on every block
 * that the reference can answer for, and has its own share of matched blocks and the counts
 * of those it failed; the shifts are over the blocks that every test matched, so two tests
 * are compared on the same ground.
 * → { blocks: {size, search, sampled, reference: {usable, rejected}, common, only},
 *     results: name → { p50, p95, … in cells, matchedPct, used, rejected } }
 */
export async function blockShifts(
  reference,
  tests,
  { size = 64, search = 16, blocks = 3000, seed = 1, channel = 'luma', minStd, minNcc, minBlocks = 5 } = {},
) {
  if (size % 2) throw new Error('the block size must be even')
  const names = Object.keys(tests)
  for (const n of names) assertOverlap(reference, tests[n])
  const margin = blockMargin(search),
    m = size + 2 * margin
  const all = referenceBlocks(reference, size, margin)
  // Read in bands of the raster, so a tile is decoded once.
  const band = (b) => Math.floor(b.row / 1024) * 1e9 + Math.floor(b.col / 1024)
  const picked = seededPick(all, blocks, seed).sort((a, b) => band(a) - band(b) || a.row - b.row || a.col - b.col)
  const refused = counts(REFERENCE_REASONS)
  const rejected = names.map(() => counts(TEST_REASONS)),
    used = names.map(() => 0),
    common = names.map(() => []),
    matched = []
  for (const { col, row } of picked) {
    const ref = await resample(reference, reference, col, row, size, size, { channel, kind: 'bilinear' })
    const why = unusable(ref, size, minStd)
    if (why) {
      refused[why]++
      continue
    }
    const here = [],
      answers = names.map(() => false)
    for (const [k, name] of names.entries()) {
      const mov = await resample(tests[name], reference, col - margin, row - margin, m, m, { channel })
      const d = matchBlock(ref, mov, size, search, { minStd, minNcc })
      if (d.why) rejected[k][d.why]++
      else {
        used[k]++
        answers[k] = true
        here.push(d)
      }
    }
    matched.push(Object.fromEntries(names.map((n, k) => [n, answers[k]])))
    if (here.length === names.length) here.forEach((d, k) => common[k].push(d))
  }
  const usable = picked.length - refused.noData - refused.flat
  if (common[0].length < minBlocks)
    throw new Error(
      `only ${common[0].length} of ${picked.length} blocks can be matched (the reference: ${listed(refused)}; ` +
        `${names.map((n, k) => `${n}: ${listed(rejected[k])}`).join('; ')})`,
    )
  return {
    blocks: {
      size,
      search,
      sampled: picked.length,
      reference: { usable, rejected: refused },
      common: common[0].length,
      only: matchedAlone(names, matched),
    },
    results: Object.fromEntries(
      names.map((n, k) => [
        n,
        { ...shiftSummary(common[k]), matchedPct: (100 * used[k]) / usable, used: used[k], rejected: rejected[k] },
      ]),
    ),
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
