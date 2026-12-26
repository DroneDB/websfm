// Renders a synthetic survey.
//
//   node scripts/bench/synth/survey/render-survey.mjs <wietrznia|zoo> --out <folder>
//     [--data <root>] [--workers 8] [--photos 1,31,65] [--scale 0.25] [--no-rasters]
//
// The survey goes to <folder>/<name>. --photos (numbers of the flight) and --scale make a
// quick proof of a few photos at a reduced size.

import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DATA, repo } from '../../lib/paths.mjs'
import { scaledLens } from './camera.mjs'
import { readObj } from './model.mjs'
import { renderSurvey } from './survey.mjs'
import { SURVEYS } from './surveys.mjs'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'out': { type: 'string' },
    'data': { type: 'string' },
    'workers': { type: 'string', default: '8' },
    'photos': { type: 'string' },
    'scale': { type: 'string', default: '1' },
    'no-rasters': { type: 'boolean', default: false },
  },
})
const survey = SURVEYS[positionals[0]]
const data = values.data ?? DATA
if (!survey || !values.out || !data) {
  console.error(`usage: render-survey.mjs <${Object.keys(SURVEYS).join('|')}> --out <folder> [--data <root>]`)
  process.exit(2)
}
const scale = Number(values.scale)
const spec = {
  ...survey,
  lens: scaledLens(survey.lens, scale),
  cell: survey.cell / scale,
}
const out = join(resolve(values.out), spec.name)
console.log(`reading ${join(data, spec.model)}`)
const model = readObj(join(data, spec.model))
const result = await renderSurvey(spec, model, out, {
  workers: Number(values.workers),
  only: values.photos ? values.photos.split(',').map((n) => Number(n) - 1) : null,
  rasters: !values['no-rasters'],
  log: (line) => console.log(line),
  provenance: {
    commit: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    args: process.argv.slice(2),
  },
})
const mean = result.times.photos.reduce((s, p) => s + p.total, 0) / result.times.photos.length
console.log(
  `${out}: ${result.cameras.length} photos, ${mean.toFixed(1)} s a photo, ${result.times.total.toFixed(0)} s in all`,
)
