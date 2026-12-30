// Height differences of one or two DEMs against a truth (or reference) DEM, on the
// truth's grid: the DEMs are read bilinearly at its cell centres, and the figures are over
// the cells that the truth and every DEM hold. Also how much of the truth each DEM covers,
// and how far its content lies sideways (block matching on the heights). `over1mPct` is the
// share of those cells that are more than 1 m wrong, and `flatRoughness` how much the DEM
// trembles from cell to cell where the ground is flat, on the DEM's own cells. `--crop` keeps
// the area inside the outline of the truth's camera positions.
//
//   node scripts/bench/score/dem.mjs (--truth <dsm.tif> | --reference <dem.tif>) --a <dem.tif> [--b <dem.tif>]
//     [--a-run <out.json>] [--b-run <out.json>] [--heights ellipsoidal] [--crop <cameras.json>]
//     [--block 64] [--search 16] [--blocks 3000] [--seed 1] [--out x.json]
// Nothing in a DEM file says which zero its heights count from: --heights states it for the
// truth, the run's result for each DEM, and the output has both.

import { againstArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { blockShifts, comparison } from './lib/blockShift.mjs'
import { heightDatums, insideCameras, readCameras, readRun } from './lib/inputs.mjs'
import { assertSameCrs, cropRaster, forEachWindow, openGeoTiff, plane, resample } from './lib/raster.mjs'
import { createHistogram, NMAD } from './lib/stats.mjs'

// Flat ground: the truth bends by less than this over two cells each way, along the rows,
// the columns and both diagonals, and stands less than GROUND_M above the lowest truth of
// the squares of GROUND_SQUARE_M around it.
const FLAT_M = 0.04,
  GROUND_M = 1,
  GROUND_SQUARE_M = 4
// Roughness is the error beside its mean over this many cells each way.
const ROUGH = 2

/** The lowest value of the squares of `side` cells around each cell's own. */
function lowestAround(z, width, height, side) {
  const w = Math.ceil(width / side),
    h = Math.ceil(height / side)
  const low = new Float32Array(w * h).fill(Infinity)
  for (let r = 0; r < height; r++)
    for (let c = 0; c < width; c++) {
      const i = Math.floor(r / side) * w + Math.floor(c / side)
      if (z[r * width + c] < low[i]) low[i] = z[r * width + c]
    }
  return (col, row) => {
    let out = Infinity
    const x = Math.floor(col / side),
      y = Math.floor(row / side)
    for (let j = Math.max(0, y - 1); j <= Math.min(h - 1, y + 1); j++)
      for (let i = Math.max(0, x - 1); i <= Math.min(w - 1, x + 1); i++) out = Math.min(out, low[j * w + i])
    return out
  }
}

/**
 * The NMAD of a DEM's error beside its mean over 5 × 5 cells, over the cells of flat ground
 * of the truth that the DEM holds with all their neighbours, on the DEM's grid.
 */
export async function flatRoughness(truth, dem) {
  const { width, height } = dem
  const z = new Float32Array(width * height),
    error = new Float32Array(width * height)
  for (let row = 0; row < height; row += 512) {
    const h = Math.min(512, height - row)
    const t = await resample(truth, dem, 0, row, width, h, { channel: 0, kind: 'bilinear' })
    const d = plane(await dem.read(0, row, width, h), 0)
    z.set(t, row * width)
    for (let i = 0; i < d.length; i++) error[row * width + i] = d[i] - t[i]
  }
  const ground = lowestAround(z, width, height, Math.max(1, Math.round(GROUND_SQUARE_M / dem.dx)))
  const rough = createHistogram(),
    spread = createHistogram(),
    residuals = []
  for (let r = ROUGH; r < height - ROUGH; r++)
    for (let c = ROUGH; c < width - ROUGH; c++) {
      const i = r * width + c
      const flat = [1, width, width + 1, width - 1].every(
        (d) => Math.abs(z[i - 2 * d] + z[i + 2 * d] - 2 * z[i]) < FLAT_M,
      )
      if (!flat || !(z[i] - ground(c, r) < GROUND_M)) continue
      let sum = 0
      for (let j = -ROUGH; j <= ROUGH; j++) for (let k = -ROUGH; k <= ROUGH; k++) sum += error[i + j * width + k]
      const e = error[i] - sum / (2 * ROUGH + 1) ** 2
      if (Number.isNaN(e)) continue
      rough.add(e)
      residuals.push(e)
    }
  if (!rough.count) return { available: false, reason: 'the DEM holds no flat ground of the truth' }
  const median = rough.quantile(0.5)
  for (const e of residuals) spread.add(Math.abs(e - median))
  return { cells: rough.count, nmad: NMAD * spread.quantile(0.5) }
}

export async function scoreDem(truth, dems, { shift = {} } = {}) {
  const names = Object.keys(dems)
  for (const n of names) assertSameCrs(truth, dems[n])
  const covered = names.map(() => 0),
    sum = names.map(() => 0),
    squares = names.map(() => 0),
    histograms = names.map(createHistogram),
    over = names.map(() => 0)
  let truthCells = 0,
    common = 0

  const forEachBlock = (visit) => forEachWindow(truth, Object.values(dems), visit, { channel: 0 })
  await forEachBlock((t, d) => {
    for (let i = 0; i < t.length; i++) {
      if (Number.isNaN(t[i])) continue
      truthCells++
      let all = true
      for (let k = 0; k < d.length; k++) {
        if (Number.isNaN(d[k][i])) all = false
        else covered[k]++
      }
      if (!all) continue
      common++
      for (let k = 0; k < d.length; k++) {
        const e = d[k][i] - t[i]
        histograms[k].add(e)
        sum[k] += e
        squares[k] += e * e
        if (Math.abs(e) > 1) over[k]++
      }
    }
  })
  if (!truthCells) throw new Error('the truth DEM holds no data')
  if (!common) throw new Error('no cell holds data in the truth and in every DEM: no overlap')

  const medians = histograms.map((h) => h.quantile(0.5))
  const spread = names.map(createHistogram)
  await forEachBlock((t, d) => {
    for (let i = 0; i < t.length; i++) {
      if (Number.isNaN(t[i]) || d.some((x) => Number.isNaN(x[i]))) continue
      for (let k = 0; k < d.length; k++) spread[k].add(Math.abs(d[k][i] - t[i] - medians[k]))
    }
  })

  let shifts
  try {
    shifts = await blockShifts(truth, dems, { channel: 0, minNcc: 0.5, ...shift })
  } catch (e) {
    shifts = { available: false, reason: e.message }
  }
  const results = Object.fromEntries(
    names.map((n, k) => [
      n,
      {
        coveragePct: (100 * covered[k]) / truthCells,
        median: medians[k],
        nmad: NMAD * spread[k].quantile(0.5),
        rmse: Math.sqrt(squares[k] / common),
        mean: sum[k] / common,
        over1mPct: (100 * over[k]) / common,
        shift: shifts.results?.[n] ?? { available: false, reason: shifts.reason },
      },
    ]),
  )
  const shares = Object.fromEntries(names.map((n) => [n, { coveragePct: results[n].coveragePct }]))
  // Without blocks to match, the cells alone say how much a DEM answers for.
  const blocks = shifts.blocks && { total: shifts.blocks.reference.usable, only: shifts.blocks.only }
  return {
    cellSize: [truth.dx, truth.dy],
    truthCells,
    commonCells: common,
    shiftBlocks: shifts.blocks ?? { available: false, reason: shifts.reason },
    ...comparison(shares, blocks),
    results,
  }
}

runScorer(import.meta.url, {
  usage:
    'dem.mjs (--truth dsm.tif | --reference dem.tif) --a a.tif [--b b.tif] [--a-run out.json] [--b-run out.json] ' +
    '[--heights ellipsoidal] [--crop cameras.json] [--block 64] [--search 16] [--blocks 3000] [--out x.json]',
  options: ['truth', 'reference', 'a', 'b', 'a-run', 'b-run', 'heights', 'crop', 'block', 'search', 'blocks', 'seed'],
  async run(v) {
    required(v, 'a')
    const { against, path } = againstArg(v)
    let truth = await openGeoTiff(path)
    if (v.crop) truth = cropRaster(truth, insideCameras(await readCameras(v.crop)))
    const dems = { A: await openGeoTiff(v.a) }
    if (v.b) dems.B = await openGeoTiff(v.b)
    const out = await scoreDem(truth, dems, {
      shift: {
        size: numberArg(v, 'block', 64),
        search: numberArg(v, 'search', 16),
        blocks: numberArg(v, 'blocks', 3000),
        seed: numberArg(v, 'seed', 1),
      },
    })
    for (const [name, key] of [
      ['A', 'a-run'],
      ['B', 'b-run'],
    ])
      if (out.results[name])
        out.results[name].heights = heightDatums(
          v.heights,
          v[key] ? (await readRun(v[key])).georef?.verticalDatum : null,
        )
    for (const [name, dem] of Object.entries(dems)) out.results[name].flatRoughness = await flatRoughness(truth, dem)
    return { against, ...out }
  },
})
