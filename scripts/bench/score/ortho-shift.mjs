// How far an orthophoto's content lies from the same content in a reference orthophoto,
// in cells of the reference (block matching; see lib/blockShift.mjs). With two runs, A and
// B are measured on the same blocks.
//
//   node scripts/bench/score/ortho-shift.mjs --reference <ortho.tif> --a <ortho.tif> [--b <ortho.tif>]
//     [--a-run <out.json>] [--b-run <out.json>] [--block 64] [--search 16] [--blocks 3000] [--seed 1] [--out x.json]

import { numberArg, required, runScorer } from './lib/cli.mjs'
import { blockShifts } from './lib/blockShift.mjs'
import { readJson } from './lib/inputs.mjs'
import { openGeoTiff } from './lib/raster.mjs'

export async function orthoShift(reference, tests, options = {}) {
  const out = await blockShifts(reference, tests, { minStd: 3, channel: 'luma', ...options })
  return { cellSize: [reference.dx, reference.dy], ...out }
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
    'ortho-shift.mjs --reference ref.tif --a a.tif [--b b.tif] [--a-run out.json] [--b-run out.json] [--out x.json]',
  options: ['reference', 'a', 'b', 'a-run', 'b-run', 'block', 'search', 'blocks', 'seed'],
  async run(v) {
    required(v, 'reference', 'a')
    const reference = await openGeoTiff(v.reference)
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
    return out
  },
})
