// The measures of each stage, and the scorer that gives them: every value, of a true input,
// of a complete run and of the truth itself, comes from the same scorer with the same
// options.

import { execFile } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const SCORE = join(dirname(fileURLToPath(import.meta.url)), '..', 'score')
const run = promisify(execFile)

/** One scorer's command line → its result, also kept at `out`. */
export async function scorer(name, args, out) {
  await mkdir(dirname(out), { recursive: true })
  await run(process.execPath, [join(SCORE, `${name}.mjs`), ...args, '--out', out], { maxBuffer: 1 << 26 })
  return JSON.parse(await readFile(out, 'utf8'))
}

const fScore = (accuracy, completeness) =>
  accuracy + completeness > 0 ? (2 * accuracy * completeness) / (accuracy + completeness) : 0

const at = (path) => (result) => path.split('/').reduce((o, k) => o?.[k], result)
const times = (path, factor) => (result) => {
  const v = at(path)(result)
  return v == null ? null : factor * v
}

const PICTURE = {
  'covered %': at('coveredPct'),
  'holes (10 cells or more)': at('holes'),
  'area of the holes, m²': at('holesM2'),
  'shift, median cm': at('shiftCm/p50'),
  'shift, p95 cm': at('shiftCm/p95'),
  'burnt-out %': at('burntPct'),
  'colour error, grey levels': at('colourError'),
  'detail correlation, median': at('detail/median'),
  'detail correlation, worst tenth': at('detail/p10'),
}

/**
 * stage → { title, args(source, truth) → the scorer's arguments, scorer, measures: name →
 * (result) → value }. A `source` is what a run has of the stage: files by name.
 */
export const STAGES = {
  cameras: {
    title: 'Cameras',
    scorer: 'positions',
    args: (s, truth) => ['--run', s.cameras, '--truth', truth.cameras, '--allow-held'],
    measures: {
      'registered photos': at('cameras/matched'),
      'position error with no fit, H mm': times('absolute/rmsH', 1000),
      'position error with no fit, V mm': times('absolute/rmsV', 1000),
      'position error after a fit, H mm': times('fitted/rmsH', 1000),
      'position error after a fit, V mm': times('fitted/rmsV', 1000),
      'focal length error %': at('focalErrorPct'),
    },
  },
  depth: {
    title: 'Depth maps',
    scorer: 'depth',
    args: (s, truth) => [
      ...['--maps', join(s.depthMaps, 'index.json'), '--run', s.cameras],
      ...['--truth', truth.cameras, '--truth-depth', truth.depth],
    ],
    measures: {
      'pixels within 1 % of the true depth, of those with one %': at('withinPct'),
      'pixels with a depth %': at('coveragePct'),
      'pixels within 1 %, of all with a true depth %': at('withinOfTruthPct'),
      '3D point error, median cm': times('pointError/median', 100),
      '3D point error, p90 cm': times('pointError/p90', 100),
      '3D points within 10 cm %': at('pointError/withinPct/0.1'),
    },
  },
  cloud: {
    title: 'Point cloud',
    scorer: 'dense',
    args: (s, truth) => [
      ...['--truth', truth.mesh, '--origin', truth.cameras, '--cloud', s.cloud, '--run', s.cameras],
      ...['--thresholds', '0.05,0.1'],
    ],
    measures: {
      'accuracy: cloud within 5 cm %': at('unsigned/withinPct/0.05'),
      'completeness: truth within 5 cm %': at('coveragePct/0.05'),
      'F-score at 5 cm': (r) => fScore(r.unsigned.withinPct['0.05'], r.coveragePct['0.05']),
      'accuracy: cloud within 10 cm %': at('unsigned/withinPct/0.1'),
      'completeness: truth within 10 cm %': at('coveragePct/0.1'),
      'F-score at 10 cm': (r) => fScore(r.unsigned.withinPct['0.1'], r.coveragePct['0.1']),
      'median distance cm': times('unsigned/median', 100),
      'points, millions': times('points', 1e-6),
    },
  },
  dem: {
    title: 'DEM',
    scorer: 'dem',
    args: (s, truth) => ['--truth', truth.dsm, '--crop', truth.cameras, '--a', s.dem, '--heights', 'ellipsoidal'],
    measures: {
      'NMAD mm': times('results/A/nmad', 1000),
      'RMSE cm': times('results/A/rmse', 100),
      'cells more than 1 m wrong %': at('results/A/over1mPct'),
      'roughness of flat ground, mm': times('results/A/flatRoughness/nmad', 1000),
      'covered %': at('results/A/coveragePct'),
    },
  },
  ortho: {
    title: 'Orthophoto',
    scorer: 'ortho-quality',
    args: (s, truth) => ['--truth', truth.ortho, '--crop', truth.cameras, '--a', s.ortho],
    measures: PICTURE,
  },
  mesh: {
    title: '3D model',
    scorer: 'mesh-distance',
    args: (s, truth) => [
      ...['--truth', truth.mesh, '--test', s.mesh, '--origin', truth.cameras, '--crop', 'cameras'],
      ...(s.meshCrs ? ['--test-crs', s.meshCrs] : []),
      ...['--thresholds', '0.05,0.1'],
    ],
    measures: {
      'mesh to truth, median cm': times('testToTruth/median', 100),
      'truth to mesh, median cm': times('truthToTest/median', 100),
      'truth within 10 cm of the mesh %': at('truthToTest/withinPct/0.1'),
    },
  },
  texture: {
    title: 'Texture, seen from above',
    scorer: 'ortho-quality',
    // The truth itself as this product is its orthophoto.
    args: (s, truth) => [
      ...['--truth', truth.ortho, '--crop', truth.cameras],
      ...(s.picture ? ['--a', s.picture] : ['--mesh', s.textured, '--run', s.cameras, '--cell', String(s.cell)]),
    ],
    measures: PICTURE,
  },
}

/** The values of a stage's measures for one source; the result is kept at `out`. */
export async function measure(stage, source, truth, out) {
  const { scorer: name, args, measures } = STAGES[stage]
  const result = await scorer(name, args(source, truth), out)
  if (stage === 'cameras') result.focalErrorPct = source.focalErrorPct
  return Object.fromEntries(Object.entries(measures).map(([label, of]) => [label, of(result) ?? null]))
}

const shown = (v) => {
  if (v == null) return '-'
  const size = Math.abs(v)
  return v.toFixed(size >= 1000 || Number.isInteger(v) ? 0 : size >= 10 ? 1 : size >= 0.1 || size === 0 ? 2 : 3)
}

/**
 * The table, as Markdown: a row a measure of each stage, a column a source, and what the
 * chain's value has beyond the true input's: the part that comes from the stages before.
 *
 * @param results  stage → { true?, noisy?, chain?, truth? } of measure()
 * @param notes  stage → what is said beneath, when a stage has no true input
 */
export function table(results, notes = {}) {
  const sources = [
    ['truth', 'truth itself'],
    ['true', 'true input'],
    ['noisy', 'true input + noise'],
    ['chain', 'complete run'],
  ].filter(([key]) => Object.values(results).some((r) => r[key]))
  const head = ['stage', 'measure', ...sources.map(([, label]) => label), 'run − true input']
  const rows = []
  for (const [stage, of] of Object.entries(results)) {
    for (const [i, label] of Object.keys(STAGES[stage].measures).entries()) {
      const difference = of.chain?.[label] != null && of.true?.[label] != null ? of.chain[label] - of.true[label] : null
      rows.push([
        i ? '' : STAGES[stage].title,
        label,
        ...sources.map(([key]) => shown(of[key]?.[label])),
        difference == null ? '-' : `${difference > 0 ? '+' : ''}${shown(difference)}`,
      ])
    }
  }
  const line = (cells) => `| ${cells.join(' | ')} |`
  return [
    line(head),
    line(head.map((_, i) => (i < 2 ? '---' : '---:'))),
    ...rows.map(line),
    ...Object.entries(notes).map(([stage, note]) => `\n${STAGES[stage].title}: ${note}`),
  ].join('\n')
}
