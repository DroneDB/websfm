// Height differences of one or two DEMs against a truth (or reference) DEM, on the
// truth's grid: the DEMs are read bilinearly at its cell centres, and the figures are over
// the cells that the truth and every DEM hold. Also how much of the truth each DEM covers,
// and how far its content lies sideways (block matching on the heights).
//
//   node scripts/bench/score/dem.mjs (--truth <dsm.tif> | --reference <dem.tif>) --a <dem.tif> [--b <dem.tif>]
//     [--a-run <out.json>] [--b-run <out.json>] [--heights ellipsoidal]
//     [--block 64] [--search 16] [--blocks 3000] [--seed 1] [--out x.json]
// Nothing in a DEM file says which zero its heights count from: --heights states it for the
// truth, the run's result for each DEM, and the output has both.

import { againstArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { blockShifts, comparison } from './lib/blockShift.mjs'
import { heightDatums, readRun } from './lib/inputs.mjs'
import { assertSameCrs, forEachWindow, openGeoTiff } from './lib/raster.mjs'
import { createHistogram, NMAD } from './lib/stats.mjs'

export async function scoreDem(truth, dems, { shift = {} } = {}) {
  const names = Object.keys(dems)
  for (const n of names) assertSameCrs(truth, dems[n])
  const covered = names.map(() => 0),
    sum = names.map(() => 0),
    squares = names.map(() => 0),
    histograms = names.map(createHistogram)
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
    '[--heights ellipsoidal] [--block 64] [--search 16] [--blocks 3000] [--out x.json]',
  options: ['truth', 'reference', 'a', 'b', 'a-run', 'b-run', 'heights', 'block', 'search', 'blocks', 'seed'],
  async run(v) {
    required(v, 'a')
    const { against, path } = againstArg(v)
    const truth = await openGeoTiff(path)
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
    return { against, ...out }
  },
})
