// Each processing stage alone from a perfect input, beside the same stage in a complete run:
// which stage causes an error.
//
//   node scripts/bench/stages.mjs <set> --build <frozen build> --chain <run folder>
//     [--stage depth,cloud,…] [--quality medium|high] [--truth <truth folder>] [--out <folder>]
//     [--port n] [--no-noise] [--proof] [--rescore]
//
// <set> is a synthetic survey (synth/survey/): its truth is in <root>/<set>/truth, the root
// $WEBSFM_SYNTH or "synth" of paths.local.json, or give --truth. --chain is a complete run of
// it with its config.json and run.* (README.md ▸ Each stage alone). The true run takes the
// photos and settings of that run. --proof adds what the scorers say of the truth itself,
// --rescore scores what an earlier run of the same --out left.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { SYNTH, scratchOut } from './lib/paths.mjs'
import { readJson } from './score/lib/inputs.mjs'
import { prepare, readChain } from './truth/inputs.mjs'
import { STAGES, measure, table } from './truth/measures.mjs'
import { openSurvey } from './truth/survey.mjs'

const RUNNER = join(fileURLToPath(new URL('.', import.meta.url)), 'websfm/run-bench.mjs')
// Settings of the complete run that the true run takes as they are.
const SETTINGS = [
  ...['images', 'sceneType', 'crs', 'memBudgetGb', 'stallMinutes', 'expect', 'flags'],
  ...['depth', 'dense', 'dem', 'ortho', 'mesh', 'texture'],
]
// What the record says of a stage that has no true input.
const NOTES = { cameras: 'no true input: the stage starts from the photos, so its error is all its own.' }

/** The stages of the true run that give `wanted` their true inputs. */
export function runStages(wanted, { noise = true, proof = false } = {}) {
  const has = (...stages) => stages.some((s) => wanted.includes(s))
  const out = []
  if (has('depth', 'cloud', 'dem', 'ortho', 'mesh', 'texture')) out.push('colmapfiles', 'georef')
  if (has('depth', 'cloud', 'ortho')) out.push('depth')
  // The proof scores the true maps themselves.
  if (has('cloud', 'ortho') || (proof && has('depth'))) out.push('truthdepth')
  if (has('cloud')) out.push('dense')
  if (has('dem', 'mesh', 'ortho')) out.push('importfile:cloud', 'adopt:cloud')
  if (has('dem', 'ortho')) out.push('dem')
  if (has('mesh')) out.push('mesh')
  if (has('ortho')) out.push('truthdem', 'ortho')
  // The textured mesh is exported from here, so the noisy mesh comes after it.
  if (has('texture')) out.push('importfile:mesh', 'adopt:mesh', 'texture:truth', 'meshexport')
  if (noise && has('dem', 'mesh')) {
    out.push('importfile:noisy', 'adopt:cloud:noisy')
    if (has('dem')) out.push('dem:noisy')
    if (has('mesh')) out.push('mesh:noisy')
  }
  return out
}

export function trueConfig({ chain, dir, stages, build, port, truthDir, mergeCell }) {
  const settings = Object.fromEntries(SETTINGS.filter((k) => k in chain.config).map((k) => [k, chain.config[k]]))
  return {
    ...settings,
    'name': `truth-${chain.config.name ?? basename(chain.dir)}`,
    build,
    port,
    'stages': stages.join(','),
    'truth': truthDir,
    'colmapFiles': join(dir, 'colmap'),
    'reference': { cameras: join(dir, 'positions.tsv'), importPoses: true, sigmaColumns: [4, 5, 6] },
    'importfile:cloud': { path: join(dir, 'cloud.ply') },
    'importfile:noisy': { path: join(dir, 'cloud-noisy.ply') },
    'importfile:mesh': { path: join(truthDir, 'mesh.ply') },
    'adopt:cloud': { mergeCell },
    'meshexport': { formats: ['obj'] },
    'exportCameras': true,
    'exportDepthMaps': true,
    'exportDem': true,
    'exportOrthoCog': true,
    'exportMesh': true,
    'exportCloudsProject': 'all',
  }
}

async function runBench(dir) {
  const log = await open(join(dir, 'console.txt'), 'w')
  const args = ['--config', join(dir, 'config.json'), '--out', join(dir, 'run'), '--profile', join(dir, 'profile')]
  const code = await new Promise((done, fail) => {
    const child = spawn(process.execPath, [RUNNER, ...args], { stdio: ['ignore', log.fd, log.fd] })
    child.on('error', fail)
    child.on('close', done)
  })
  await log.close()
  if (code !== 0) {
    const tail = (await readFile(join(dir, 'console.txt'), 'utf8')).split('\n').slice(-25).join('\n')
    throw new Error(`the run of the true inputs ended with ${code}:\n${tail}`)
  }
  await rm(join(dir, 'profile'), { recursive: true, force: true })
}

const truthFiles = (dir) => ({
  cameras: join(dir, 'cameras.json'),
  depth: join(dir, 'depth'),
  mesh: join(dir, 'mesh.ply'),
  dsm: join(dir, 'dsm.tif'),
  ortho: join(dir, 'ortho.tif'),
})

// A run's files by the names that the measures read.
const sourceOf = (prefix, extra = {}) => ({
  cameras: `${prefix}.cameras.json`,
  depthMaps: `${prefix}.depthmaps`,
  cloud: `${prefix}.dense.project.bin`,
  dem: `${prefix}.dem.tif`,
  ortho: `${prefix}.ortho.tif`,
  mesh: `${prefix}.mesh.ply`,
  textured: `${prefix}.export-obj.zip`,
  ...extra,
})

/** The focal length of a run's cameras beside the truth's, in per cent: the mean. */
function focalError(chain, survey) {
  const all = [...chain.run.cameras.values()].map((c) => c.K.fx / survey.lens.fx - 1)
  return (100 * all.reduce((s, v) => s + v, 0)) / all.length
}

// The truth itself as a stage's result: the true maps as the engine's codec stored them, the
// true cloud as it was handed over, the true rasters and mesh.
async function truthSource(dir, survey, truth) {
  const prefix = join(dir, 'truth')
  const source = {
    cameras: `${join(dir, 'run')}.cameras.json`,
    depthMaps: `${join(dir, 'run')}.in.depthmaps`,
    dem: truth.dsm,
    ortho: truth.ortho,
    mesh: truth.mesh,
    picture: truth.ortho,
  }
  const sample = join(dir, 'cloud.ply')
  if (existsSync(sample)) {
    const ply = await readFile(sample)
    const start = ply.indexOf('end_header\n') + 11
    const count = (ply.length - start) / 27
    const points = new Float64Array(3 * count)
    for (let i = 0; i < count; i++)
      points.set(survey.toCrs([0, 1, 2].map((c) => ply.readFloatLE(start + 27 * i + 4 * c))), 3 * i)
    source.cloud = `${prefix}.dense.project.bin`
    await writeFile(source.cloud, points)
    await copyFile(source.cameras, `${prefix}.cameras.json`)
    await writeFile(
      `${prefix}.json`,
      JSON.stringify({
        stages: {
          georef: { exportCameras: { file: `${prefix}.cameras.json` } },
          cloud: { file: source.cloud, points: count, totalPoints: count, stride: 1 },
        },
      }),
    )
    source.cloudCameras = `${prefix}.cameras.json`
  }
  return source
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'build': { type: 'string' },
      'chain': { type: 'string' },
      'stage': { type: 'string' },
      'quality': { type: 'string' },
      'truth': { type: 'string' },
      'out': { type: 'string' },
      'port': { type: 'string' },
      'no-noise': { type: 'boolean' },
      'proof': { type: 'boolean' },
      'rescore': { type: 'boolean' },
    },
  })
  const [set] = positionals
  if (!set || !values.chain || !(values.build || values.rescore))
    throw new Error('usage: stages.mjs <set> --build <frozen build> --chain <run folder> [--stage …]')
  const truthDir = resolve(values.truth ?? (SYNTH ? join(SYNTH, set, 'truth') : ''))
  if (!values.truth && !SYNTH)
    throw new Error('where are the surveys? $WEBSFM_SYNTH, "synth" in paths.local.json or --truth')
  const chain = await readChain(resolve(values.chain))
  const ran = chain.record.stages.depth?.settings?.quality ?? null
  if (values.quality && ran && values.quality !== ran)
    throw new Error(`the complete run computed its depth maps at ${ran}, not ${values.quality}`)
  const wanted = values.stage ? values.stage.split(',') : Object.keys(STAGES)
  for (const s of wanted) if (!STAGES[s]) throw new Error(`unknown stage "${s}": ${Object.keys(STAGES).join(', ')}`)
  const noise = !values['no-noise']
  const dir = resolve(values.out ?? scratchOut(`stages-${set}`))
  await mkdir(dir, { recursive: true })
  const truth = truthFiles(truthDir)
  const survey = await openSurvey(truthDir)

  const stages = runStages(wanted, { noise, proof: values.proof })
  if (stages.length && !values.rescore) {
    const needs = {
      cloud: stages.includes('importfile:cloud') || (!!values.proof && wanted.includes('cloud')),
      noise: stages.includes('importfile:noisy'),
    }
    const { made } = await prepare({ chain, truthDir, dir, needs })
    await writeFile(join(dir, 'prepared.json'), JSON.stringify(made, null, 2) + '\n')
    console.log(`true inputs: ${JSON.stringify(made)}`)
    const quality = values.quality ?? ran
    const config = trueConfig({
      chain,
      dir,
      stages,
      truthDir,
      build: resolve(values.build),
      port: Number(values.port ?? 4180),
      mergeCell: made.mergeCell,
    })
    if (quality) config.depth = { ...config.depth, quality }
    await writeFile(join(dir, 'config.json'), JSON.stringify(config, null, 2) + '\n')
    await runBench(dir)
  }

  const prefix = join(dir, 'run')
  const cell = chain.record.stages.ortho?.gsd
  const sources = {
    chain: sourceOf(chain.prefix, {
      meshCrs: chain.run.georef?.crs,
      focalErrorPct: focalError(chain, survey),
      cell,
    }),
    true: sourceOf(prefix, { meshCrs: survey.crs, cell }),
    ...(noise && {
      noisy: sourceOf(prefix, {
        dem: `${prefix}.noisy.dem.tif`,
        mesh: `${prefix}.noisy.mesh.ply`,
        meshCrs: survey.crs,
      }),
    }),
    ...(values.proof && { truth: await truthSource(dir, survey, truth) }),
  }
  const results = {}
  for (const stage of wanted) {
    results[stage] = {}
    for (const [name, source] of Object.entries(sources)) {
      if (stage === 'cameras' && name !== 'chain') continue
      if (name === 'noisy' && !['dem', 'mesh'].includes(stage)) continue
      // dense.mjs takes the run that says what the cloud's file holds.
      const given = stage === 'cloud' && source.cloudCameras ? { ...source, cameras: source.cloudCameras } : source
      const out = join(dir, 'scores', `${name}-${stage}.json`)
      results[stage][name] = await measure(stage, given, truth, out)
      console.log(`scored ${stage}: ${name}`)
    }
  }
  const notes = Object.fromEntries(Object.entries(NOTES).filter(([s]) => wanted.includes(s)))
  const text = table(results, notes)
  const made = existsSync(join(dir, 'prepared.json')) ? await readJson(join(dir, 'prepared.json')) : null
  await writeFile(
    join(dir, 'stages.json'),
    JSON.stringify(
      { set, chain: chain.dir, commit: chain.record.commit, quality: ran, inputs: made, stages: results },
      null,
      2,
    ) + '\n',
  )
  await writeFile(join(dir, 'stages.md'), text + '\n')
  console.log(`\n${text}\n\n${join(dir, 'stages.json')}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
