// The bench runs that make and check frozen inputs: which stages each runs, how it is
// started, and what of its result is compared.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { outcomeOf } from '../campaign/records.mjs'
import { DATA, EVAL, EXP, checkOut, expDir, repo } from '../lib/paths.mjs'
import { withRoots } from '../suites/gate-sets.mjs'
import { refuseLaterContent } from './archive.mjs'
import { CHAIN, MIN_FREE_BYTES, upstreamOf } from './inputs.mjs'

const RUN_BENCH = join(repo, 'scripts/bench/websfm/run-bench.mjs')
const SETS = join(repo, 'scripts/bench/inputs/sets.json')

export const readSets = () => JSON.parse(readFileSync(SETS, 'utf8'))

/** The sets a command names (`all`: the file's list), their roots filled in. */
export function chooseSets(names, sets = readSets(), roots = { data: DATA, eval: EVAL }) {
  const wanted = names.flatMap((n) => (n === 'all' ? sets.all : [n]))
  return wanted.map((id) => {
    const set = sets.sets[id]
    if (!set) throw new Error(`no set "${id}" (${Object.keys(sets.sets).join(', ')}, all)`)
    return { id, ...withRoots(set, roots) }
  })
}

/** The options both commands have. */
export function commandLine(argv, extra = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        ['build', 'version', 'extra', 'port', ...Object.keys(extra)].map((k) => [k, { type: 'string' }]),
      ),
      dry: { type: 'boolean' },
    },
  })
  const version = values.version == null ? null : Number(values.version)
  if (version != null && !(Number.isInteger(version) && version >= 1)) throw new Error('--version is a number from 1')
  return { sets: positionals, flags: { ...values, version } }
}

/** The bench config of a set's runs: the set's keys, the mesh left for the texture stage. */
export const setConfig = (set, extra = {}) => ({
  name: `inputs-${set.id}`,
  images: set.images,
  ...set.config,
  mesh: { ...set.config.mesh, texture: false },
  ...extra,
  // The stages end one by one, the octree before the DEM.
  followApp: false,
})

/** The stage a set's inputs are made for. */
export const inputStages = (set) => (set.keep ? ['depth'] : CHAIN)

/** The photos of the trial run: enough for a model, few enough to take minutes. */
export const TRIAL_PHOTOS = 20

/**
 * The runs that make a set's inputs: `{ label, stages, config }`. A set is exported by one
 * run, a project file before each stage, and the same stages run a second time without any
 * export, to compare. Before the two, the exporting run is tried on a few photos
 * (refuseTrial). A `keep` set has the exporting run alone.
 */
export function makingRuns(set, config) {
  const file = { kind: 'project', settings: { includeDerived: true }, minFreeBytes: MIN_FREE_BYTES }
  const exporting = (stages) => Object.fromEntries(stages.map((s) => [`export:${s}`, file]))
  if (set.keep) {
    const { every } = set.keep
    const stages = ['detect', 'match', 'recon', 'enable:off', 'depth', 'enable:on', 'export:depth']
    return [
      {
        label: 'export',
        stages,
        config: {
          ...config,
          ...exporting(['depth']),
          'enable:off': { every, enabled: false },
          'enable:on': { every, enabled: true },
        },
      },
    ]
  }
  const exported = {
    label: 'export',
    stages: CHAIN.flatMap((s) => [`export:${s}`, s]),
    config: { ...config, ...exporting(CHAIN) },
  }
  return [
    { ...exported, label: 'trial', config: { ...exported.config, limit: TRIAL_PHOTOS } },
    { label: 'complete', stages: CHAIN, config },
    exported,
  ]
}

/**
 * Throws when the trial run shows what would stop the inputs from being published: a stage
 * without a digest, or a project file that holds what its stage must make. Found in minutes,
 * not after the hours of the complete chain.
 */
export async function refuseTrial(result) {
  const digests = stageDigests(result)
  for (const stage of CHAIN) {
    if (!digests[stage]) throw new Error(`the trial run gave ${noDigest(result, stage)} for ${stage}`)
    await refuseLaterContent({ stage, archive: result.stages[`export:${stage}`].files[0].file, manifest: {} })
  }
}

/** A new folder for one command's runs, in today's experiment of the set; its own also beside a command that starts in the same second. */
export function runFolder(set, label) {
  const list = existsSync(EXP) ? readdirSync(EXP) : []
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19)
  const dir = checkOut(join(expDir(`inputs-${set}`, { list }), `${label}-${stamp}-`), 'the run folder')
  mkdirSync(dirname(dir), { recursive: true })
  return mkdtempSync(dir)
}

/**
 * One bench run in `dir`, with its own browser profile, deleted afterwards. Throws when
 * the run, a stage of it or the app failed. → the run's JSON
 */
export async function runBench({ dir, label, config, stages, build, port, args = [] }) {
  await mkdir(dir, { recursive: true })
  const configFile = join(dir, `${label}.config.json`)
  const out = join(dir, label)
  const profile = `${out}.profile`
  await writeFile(
    configFile,
    JSON.stringify({ ...config, ...(stages && { stages: stages.join(',') }) }, null, 2) + '\n',
  )
  console.log(`== run ${label}: ${out}.log`)
  const run = spawnSync(
    process.execPath,
    [
      RUN_BENCH,
      ...['--config', configFile, '--build', build, '--out', out, '--profile', profile],
      ...(port ? ['--port', port] : []),
      ...args,
    ],
    { cwd: repo, stdio: 'inherit' },
  )
  await rm(profile, { recursive: true, force: true })
  const file = `${out}.json`
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  const { state, reason } = outcomeOf({ exit: run.status, signal: run.signal, result, logTail: '' })
  if (state !== 'ok') throw new Error(`the run ${label} failed (${state}): ${reason}`)
  return result
}

// What a run gives a digest of: the stages, and the octree of the dense cloud, which the
// dense stage builds.
const DIGESTED = [...CHAIN, 'octree']

/** The digest a run gave for each stage, and the octree, that has one. */
export const stageDigests = (result) =>
  Object.fromEntries(DIGESTED.flatMap((s) => (result.stages[s]?.digest ? [[s, result.stages[s].digest]] : [])))

const noDigest = (result, stage) => {
  const why = result.stages[stage]?.digestError
  return why ? `no digest (${why})` : 'no digest'
}

/**
 * How the exporting run differs from the uninterrupted one: one line a stage. A stage
 * without a digest in either run is a difference; only the octree may be absent from both
 * (a cloud too small to get one).
 */
export function differences(complete, exported) {
  const [a, b] = [stageDigests(complete), stageDigests(exported)]
  return DIGESTED.flatMap((stage) => {
    if (stage === 'octree' && !complete.stages.octree && !exported.stages.octree) return []
    if (a[stage] && a[stage] === b[stage]) return []
    return [
      `${stage}: ${a[stage] ?? noDigest(complete, stage)} in the uninterrupted run, ${b[stage] ?? noDigest(exported, stage)} while exporting`,
    ]
  })
}

/**
 * The digest of what `name` made, as the input of `stage` holds it. Matching may detect some
 * photos again, and a stage after it opens those features.
 */
export const heldDigest = (result, name, stage) =>
  (name === 'detect' && upstreamOf(stage).includes('match') && result.stages.match?.featuresDigest) ||
  stageDigests(result)[name]
