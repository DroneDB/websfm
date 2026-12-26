// How far an orthophoto's content lies from the same content in a reference orthophoto,
// in cells of the reference (block matching; see lib/blockShift.mjs), and how much of the
// reference it covers. With two runs, the shifts of A and B are those of the blocks that
// both can answer.
//
//   node scripts/bench/score/ortho-shift.mjs (--truth <ortho.tif> | --reference <ortho.tif>) --a <ortho.tif> [--b <ortho.tif>]
//     [--a-run <out.json>] [--b-run <out.json>] [--block 64] [--search 16] [--blocks 3000] [--seed 1] [--out x.json]

import { againstArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { blockShifts, comparison } from './lib/blockShift.mjs'
import { readJson } from './lib/inputs.mjs'
import { forEachWindow, openGeoTiff } from './lib/raster.mjs'

export async function orthoShift(reference, tests, options = {}) {
  const out = await blockShifts(reference, tests, { minStd: 3, channel: 'luma', ...options })
  const names = Object.keys(tests)
  let cells = 0
  const covered = names.map(() => 0)
  await forEachWindow(reference, Object.values(tests), (r, planes) => {
    for (let i = 0; i < r.length; i++) {
      if (Number.isNaN(r[i])) continue
      cells++
      for (let k = 0; k < planes.length; k++) if (!Number.isNaN(planes[k][i])) covered[k]++
    }
  })
  const results = Object.fromEntries(
    names.map((n, k) => [n, { ...out.results[n], coveragePct: (100 * covered[k]) / cells }]),
  )
  const shares = Object.fromEntries(names.map((n) => [n, { coveragePct: results[n].coveragePct }]))
  const blocks = { total: out.blocks.reference.usable, only: out.blocks.only }
  return {
    cellSize: [reference.dx, reference.dy],
    blocks: out.blocks,
    ...comparison(shares, blocks),
    results,
  }
}

/** The sharpness and seam figures the app stored with the orthophoto, from a bench result. */
export function orthoRunStats(result) {
  const o = result?.stages?.ortho
  if (!o?.stats) return { available: false, reason: 'the run output has no stages.ortho.stats' }
  const { sharpness = null, seamStep = null, seamRatio = null, seamDensity = null } = o.stats
  return { cellSize: o.gsd ?? null, sharpness, seamStep, seamRatio, seamDensity }
}

runScorer(import.meta.url, {
  usage:
    'ortho-shift.mjs (--truth ref.tif | --reference ref.tif) --a a.tif [--b b.tif] [--a-run out.json] ' +
    '[--b-run out.json] [--out x.json]',
  options: ['truth', 'reference', 'a', 'b', 'a-run', 'b-run', 'block', 'search', 'blocks', 'seed'],
  async run(v) {
    required(v, 'a')
    const { against, path } = againstArg(v)
    const reference = await openGeoTiff(path)
    const tests = { A: await openGeoTiff(v.a) }
    if (v.b) tests.B = await openGeoTiff(v.b)
    const out = await orthoShift(reference, tests, {
      size: numberArg(v, 'block', 64),
      search: numberArg(v, 'search', 16),
      blocks: numberArg(v, 'blocks', 3000),
      seed: numberArg(v, 'seed', 1),
    })
    for (const [name, key] of [
      ['A', 'a-run'],
      ['B', 'b-run'],
    ])
      if (out.results[name]) out.results[name].run = orthoRunStats(v[key] ? await readJson(v[key]) : null)
    return { against, ...out }
  },
})
