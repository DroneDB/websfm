// What an orthophoto, or a textured mesh seen from above, has of the true orthophoto:
//   coveredPct   of the surveyed area where the truth has a colour, the share that the product fills
//   holes        connected empty areas of 10 cells or more there, and their area
//   burntPct     cells clipped at 255 in a channel where the truth is not near it
//   colourError  mean absolute difference of a channel after one gain and offset for each
//   detail       of blocks brought onto the truth by their own shift, the correlation of
//                what is finer than 2 cells: the median block and the worst tenth
//   shift        how far the content lies from the truth's (lib/blockShift.mjs)
// The figures are on the product's own cells, each of which takes the mean of the true cells
// whose centres it holds; `--crop` is the outline of the truth's camera positions.
//
//   node scripts/bench/score/ortho-quality.mjs --truth <ortho.tif> --crop <cameras.json>
//     (--a <ortho.tif> | --mesh <export-obj.zip> --run <cameras export> --cell <m>) [--out x.json]

import { matchBlock, blockMargin, seededPick } from './lib/blockShift.mjs'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { insideCameras, productFrame, readCameras, readRun } from './lib/inputs.mjs'
import { cropRaster, openGeoTiff, resample } from './lib/raster.mjs'
import { summary } from './lib/stats.mjs'
import { meshFromAbove } from './lib/topView.mjs'
import { orthoShift } from './ortho-shift.mjs'

const HOLE_CELLS = 10
const BLOCK = 64,
  SEARCH = 6,
  BLOCKS = 600
// A block of the truth flatter than this, in grey levels, says nothing of detail.
const FLAT_STD = 6

/** The mean of the `source` cells whose centres each cell of `grid` holds, a channel each. */
export async function meanOnGrid(source, grid) {
  const size = grid.width * grid.height
  const sums = Array.from({ length: source.channels }, () => new Float32Array(size)),
    counts = new Uint16Array(size)
  for (let row = 0; row < source.height; row += 1024) {
    const h = Math.min(1024, source.height - row)
    const { data, valid } = await source.read(0, row, source.width, h)
    for (let j = 0, i = 0; j < h; j++) {
      const r = Math.floor((grid.y0 - (source.y0 - (row + j + 0.5) * source.dy)) / grid.dy)
      for (let k = 0; k < source.width; k++, i++) {
        if (!valid[i] || r < 0 || r >= grid.height) continue
        const c = Math.floor((source.x0 + (k + 0.5) * source.dx - grid.x0) / grid.dx)
        if (c < 0 || c >= grid.width) continue
        const o = r * grid.width + c
        counts[o]++
        for (let b = 0; b < sums.length; b++) sums[b][o] += data[b][i]
      }
    }
  }
  for (const s of sums) for (let i = 0; i < size; i++) s[i] = counts[i] ? s[i] / counts[i] : NaN
  return sums
}

/** Connected areas (4 neighbours) of `empty` of at least `least` cells: → { count, cells }. */
export function holes(empty, width, least = HOLE_CELLS) {
  const seen = new Uint8Array(empty.length),
    stack = []
  let count = 0,
    cells = 0
  for (let start = 0; start < empty.length; start++) {
    if (!empty[start] || seen[start]) continue
    seen[start] = 1
    stack.push(start)
    let n = 0
    while (stack.length) {
      const i = stack.pop()
      n++
      const x = i % width
      for (const j of [x > 0 ? i - 1 : -1, x < width - 1 ? i + 1 : -1, i - width, i + width]) {
        if (j < 0 || j >= empty.length || !empty[j] || seen[j]) continue
        seen[j] = 1
        stack.push(j)
      }
    }
    if (n >= least) {
      count++
      cells += n
    }
  }
  return { count, cells }
}

// Gaussian blur of a square block, its edges mirrored.
function blur(a, n, sigma = 2) {
  const reach = Math.ceil(3 * sigma)
  const kernel = Array.from({ length: 2 * reach + 1 }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * sigma * sigma)))
  const total = kernel.reduce((s, v) => s + v, 0)
  const mirror = (i) => (i < 0 ? -i - 1 : i >= n ? 2 * n - i - 1 : i)
  const pass = (src, stride, step) => {
    const out = new Float32Array(n * n)
    for (let line = 0; line < n; line++)
      for (let i = 0; i < n; i++) {
        let s = 0
        for (let k = -reach; k <= reach; k++) s += kernel[k + reach] * src[line * stride + mirror(i + k) * step]
        out[line * stride + i * step] = s / total
      }
    return out
  }
  return pass(pass(a, n, 1), 1, n)
}

/** The correlation of what is finer than the blur of two blocks, their edges left out. */
export function detailCorrelation(a, b, n, edge = 8) {
  const fine = (x) => {
    const low = blur(x, n)
    return x.map((v, i) => v - low[i])
  }
  const p = fine(a),
    q = fine(b)
  let k = 0,
    sp = 0,
    sq = 0,
    spp = 0,
    sqq = 0,
    spq = 0
  for (let r = edge; r < n - edge; r++)
    for (let c = edge; c < n - edge; c++) {
      const x = p[r * n + c],
        y = q[r * n + c]
      k++
      sp += x
      sq += y
      spp += x * x
      sqq += y * y
      spq += x * y
    }
  const d = Math.sqrt((spp - (sp * sp) / k) * (sqq - (sq * sq) / k))
  return d > 0 ? (spq - (sp * sq) / k) / d : 0
}

const luma = (data, i) => 0.299 * data[0][i] + 0.587 * data[1][i] + 0.114 * data[2][i]

/**
 * @param truth  the true orthophoto, its rasters already cropped to the scored area
 * @param product  the raster scored, red green blue
 * @param inArea  (x, y) → whether a place is in the scored area
 */
export async function orthoQuality(truth, product, inArea, { seed = 1 } = {}) {
  const { width, height, x0, y0, dx, dy } = product
  const size = width * height
  const truthMean = await meanOnGrid(truth, product)
  const window = await product.read(0, 0, width, height)
  const known = new Uint8Array(size),
    empty = new Uint8Array(size),
    both = new Uint8Array(size)
  let knownCells = 0,
    covered = 0,
    burnt = 0
  for (let r = 0, i = 0; r < height; r++)
    for (let c = 0; c < width; c++, i++) {
      known[i] = !Number.isNaN(truthMean[0][i]) && inArea(x0 + (c + 0.5) * dx, y0 - (r + 0.5) * dy) ? 1 : 0
      if (!known[i]) continue
      knownCells++
      if (!window.valid[i]) {
        empty[i] = 1
        continue
      }
      both[i] = 1
      covered++
      const clipped = window.data.slice(0, 3).some((d) => d[i] >= 254.5)
      if (clipped && Math.max(truthMean[0][i], truthMean[1][i], truthMean[2][i]) < 250) burnt++
    }
  if (!covered) throw new Error('the product covers nothing of the true orthophoto')

  // One gain and offset a channel, from every 17th cell; then the mean error over all.
  let colourError = 0
  for (let b = 0; b < 3; b++) {
    const x = window.data[b],
      y = truthMean[b]
    let n = 0,
      sx = 0,
      sy = 0,
      sxx = 0,
      sxy = 0,
      at = 0
    for (let i = 0; i < size; i++) {
      if (!both[i] || at++ % 17) continue
      n++
      sx += x[i]
      sy += y[i]
      sxx += x[i] * x[i]
      sxy += x[i] * y[i]
    }
    const gain = (n * sxy - sx * sy) / (n * sxx - sx * sx),
      offset = (sy - gain * sx) / n
    let sum = 0
    for (let i = 0; i < size; i++) if (both[i]) sum += Math.abs(gain * x[i] + offset - y[i])
    colourError += sum / covered / 3
  }

  const margin = blockMargin(SEARCH),
    m = BLOCK + 2 * margin
  const places = []
  for (let row = margin; row + BLOCK + margin <= height; row += BLOCK)
    for (let col = margin; col + BLOCK + margin <= width; col += BLOCK) {
      let whole = true
      for (let r = row; whole && r < row + BLOCK; r++)
        for (let c = col; c < col + BLOCK; c++)
          if (!both[r * width + c]) {
            whole = false
            break
          }
      if (whole) places.push({ col, row })
    }
  const correlations = []
  for (const { col, row } of seededPick(places, BLOCKS, seed)) {
    const ref = new Float32Array(BLOCK * BLOCK)
    for (let r = 0; r < BLOCK; r++)
      for (let c = 0; c < BLOCK; c++) ref[r * BLOCK + c] = luma(truthMean, (row + r) * width + col + c)
    const mean = ref.reduce((s, v) => s + v, 0) / ref.length
    if (Math.sqrt(ref.reduce((s, v) => s + (v - mean) ** 2, 0) / ref.length) < FLAT_STD) continue
    const mov = await resample(product, product, col - margin, row - margin, m, m, { channel: 'luma' })
    const d = matchBlock(ref, mov, BLOCK, SEARCH, { minNcc: 0.3 })
    // A block that cannot be brought onto the truth has none of its detail.
    if (d.why) {
      if (d.why !== 'noData') correlations.push(0)
      continue
    }
    const moved = { x0: product.x0 + d.dx * dx, y0: product.y0 - d.dy * dy, dx, dy }
    const aligned = await resample(product, moved, col, row, BLOCK, BLOCK, { channel: 'luma' })
    if (aligned.some(Number.isNaN)) continue
    correlations.push(detailCorrelation(ref, aligned, BLOCK))
  }
  if (!correlations.length) throw new Error('no block of the true orthophoto has detail that the product covers')
  const sorted = [...correlations].sort((a, b) => a - b)

  const { results } = await orthoShift(truth, { A: product })
  const h = holes(empty, width)
  return {
    cellSize: dx,
    coveredPct: (100 * covered) / knownCells,
    holes: h.count,
    holesM2: h.cells * dx * dy,
    burntPct: (100 * burnt) / covered,
    colourError,
    detail: { blocks: sorted.length, median: summary(sorted).p50, p10: sorted[Math.floor(0.1 * (sorted.length - 1))] },
    shiftCm: { p50: 100 * results.A.p50 * truth.dx, p95: 100 * results.A.p95 * truth.dx },
    matchedPct: results.A.matchedPct,
  }
}

runScorer(import.meta.url, {
  usage:
    'ortho-quality.mjs --truth ortho.tif --crop cameras.json (--a ortho.tif | --mesh export-obj.zip ' +
    '--run x.cameras.json --cell m) [--out x.json]',
  options: ['truth', 'crop', 'a', 'mesh', 'run', 'cell', 'seed'],
  async run(v) {
    required(v, 'truth', 'crop')
    if (!v.a === !v.mesh) throw new Error('give one of --a and --mesh')
    const inArea = insideCameras(await readCameras(v.crop))
    const truth = cropRaster(await openGeoTiff(v.truth), inArea)
    let product
    if (v.a) product = await openGeoTiff(v.a)
    else {
      required(v, 'run', 'cell')
      const frame = productFrame(await readRun(v.run))
      const cell = numberArg(v, 'cell', null)
      // The grid of the true orthophoto's area, the same for every run.
      const grid = {
        x0: truth.x0,
        y0: truth.y0,
        cell,
        width: Math.floor((truth.width * truth.dx) / cell),
        height: Math.floor((truth.height * truth.dy) / cell),
      }
      product = { ...(await meshFromAbove(v.mesh, grid, frame.toCrs)), crs: truth.crs }
    }
    return { against: 'truth', ...(await orthoQuality(truth, product, inArea, { seed: numberArg(v, 'seed', 1) })) }
  },
})
