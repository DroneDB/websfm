// The regression gate: the sets of gate.json through every stage of the pipeline, from the
// photos to the textured mesh, held to the committed baseline (gate-baseline.json). Run it
// for any change to a processing step, and give its lines in the commit
// (docs/conventions.md ▸ An option or not). The app is built once, into <out>/app.build,
// which every set serves and the run then deletes.
//
//   node scripts/bench/suites/gate.mjs
//        [--changed <stage>]     this stage and the later ones are meant to give other
//                                output: judged by their numbers, not by their digests
//        [--only <id>[,<id>…]] [--sets <manifest>]  pick sets; add those of another manifest
//        [--baseline <file>]     another baseline (for sets of your own)
//        [--with <json>]         config keys laid over every set's, to try a setting:
//                                --with '{"depth":{"maxSources":9}}'
//        [--out <dir>] [--port 4187] [--build <dir>]  `build`: serve an existing build; only
//                                one frozen from HEAD (campaign ▸ freeze) can write a baseline
//        [--dump]                also save each set's SfM input, for the CPU gate
//        [--write-baseline]      make this run the baseline (a clean tree, every set)
//        [--add-environment]     add this environment's digests to the baseline after a
//                                run that passes (a clean tree, every set)
//
// Exit code 0: every stage of every set passes. 1: one fails (gate-verdict.mjs says when;
// a stage on the wrong backend fails). 2: the gate could not run.
// A run of every default set, of this tree's own build and settings, goes to
// .git/websfm-gate.log by commit, which the pre-push hook (.githooks/pre-push) reads. With
// --changed or --baseline the log says so, and the hook does not take it for a full pass.
import { spawn, spawnSync } from 'node:child_process'
import { appendFile, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { readTruth, scoreCameras } from '../score/camera-score.mjs'
import { EXP, checkOut, repo, today } from '../lib/paths.mjs'
import { machine, photoList } from '../lib/record.mjs'
import { describeBuild } from '../campaign/build.mjs'
import { BASELINE, dumpPath, loadSets } from './gate-sets.mjs'
import { BACKGROUND, STAGES, baselineOf, judge, ledgerLine, report, runOf } from './gate-verdict.mjs'

const stop = (message) => {
  console.error(message)
  process.exit(2)
}
process.on('uncaughtException', (e) => stop(e.message))

const { values: args } = parseArgs({
  options: {
    ...Object.fromEntries(
      ['only', 'sets', 'baseline', 'changed', 'with', 'build', 'out', 'port'].map((k) => [k, { type: 'string' }]),
    ),
    ...Object.fromEntries(['dump', 'write-baseline', 'add-environment'].map((k) => [k, { type: 'boolean' }])),
  },
})
const writing = args['write-baseline'] || args['add-environment']
const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' }).stdout.trim()
const sha = git('rev-parse', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=no', '--', 'src', 'crates', 'scripts', 'tests') !== ''
// What ran is this commit's code (a build made now, or one frozen from it) with the sets'
// own settings.
const frozenHere = (dir) => {
  try {
    const build = describeBuild(resolve(dir))
    return build.commit === sha && build.dirty === false
  } catch {
    return false
  }
}
const asCommitted = !args.with && (!args.build || frozenHere(args.build))
if (args.changed && !STAGES.includes(args.changed)) stop(`--changed takes a stage: ${STAGES.join(', ')}`)
if (writing && (dirty || args.only || !asCommitted))
  stop('a baseline is written from a clean tree and every set, without --with; a --build must be frozen from HEAD')
if (args['write-baseline'] && args['add-environment']) stop('--write-baseline or --add-environment, not both')

const sets = loadSets({ extra: args.sets, only: args.only })
for (const s of sets)
  if (!existsSync(s.config.images)) stop(`${s.id}: no photos at ${s.config.images} (scripts/bench/README.md)`)
const overlay = args.with ? JSON.parse(args.with) : {}
const baselinePath = args.baseline ? resolve(args.baseline) : BASELINE
const baseline = existsSync(baselinePath) ? JSON.parse(await readFile(baselinePath, 'utf8')) : { sets: {} }
// Every gate run of a day in one experiment, a folder per commit.
const out = checkOut(resolve(args.out ?? join(EXP, `${today()}-gate`, sha.slice(0, 7))))
const port = Number(args.port ?? 4187)
await mkdir(out, { recursive: true })

const run = (argv, logPath, env = {}) =>
  new Promise((done) => {
    const p = spawn(process.execPath, argv, {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    })
    const chunks = []
    p.stdout.on('data', (d) => chunks.push(d))
    p.stderr.on('data', (d) => chunks.push(d))
    p.on('close', async (code) => {
      await writeFile(logPath, Buffer.concat(chunks))
      done(code)
    })
  })

// One production build for every set: they differ only in data and settings.
const buildDir = args.build ? resolve(args.build) : join(out, 'app.build')
if (!args.build) {
  process.stdout.write('build … ')
  const t0 = Date.now()
  const code = await run(
    [
      join(repo, 'node_modules/vite/bin/vite.js'),
      'build',
      '--config',
      'scripts/bench/websfm/vite.bench.config.mjs',
      '--logLevel',
      'warn',
    ],
    join(out, 'build.log'),
    { BENCH_OUT_DIR: buildDir },
  )
  if (code !== 0) stop(`FAILED (exit ${code}, see ${join(out, 'build.log')})`)
  console.log(`${((Date.now() - t0) / 1000).toFixed(0)} s`)
}

const verdicts = []
const runs = {}
for (const s of sets) {
  const stages = s.stages.filter((stage) => !BACKGROUND.includes(stage))
  const cfg = {
    name: `gate-${s.id}`,
    build: buildDir,
    ...s.config,
    ...overlay,
    stages: stages.join(','),
    port,
    ...(args.dump ? { dumpSfmInput: true } : {}),
  }
  const prefix = join(out, s.id)
  await writeFile(`${prefix}.config.json`, JSON.stringify(cfg, null, 2))
  // A result of an earlier run in this folder is not this run's.
  await rm(`${prefix}.json`, { force: true })
  process.stdout.write(`${s.id} … `)
  const t0 = Date.now()
  const code = await run(
    [join(repo, 'scripts/bench/websfm/run-bench.mjs'), '--config', `${prefix}.config.json`, '--out', prefix],
    `${prefix}.console`,
  )
  const seconds = ((Date.now() - t0) / 1000).toFixed(0)
  console.log(`${seconds} s${code ? ` (exit ${code}, see ${prefix}.console and .log)` : ''}`)
  const result = await readFile(`${prefix}.json`, 'utf8').then(JSON.parse, () => null)
  const list = photoList(cfg.images, cfg)
  const r = runOf(result, { driver: machine().driver, photos: { count: list.files, sha256: list.sha256 } })
  // A run that stopped without writing why.
  if (code && !r.error) r.error = { message: `the bench ended with exit code ${code}` }
  const model = result?.stages?.recon?.model
  if (s.truth && model) {
    const c = scoreCameras(model, readTruth(s.truth))
    Object.assign(r.stages.recon.metrics, { off: c.off, medianError: c.median })
  }
  if (args.dump && code === 0) {
    await mkdir(dirname(dumpPath(s.id)), { recursive: true })
    await copyFile(`${prefix}.recon.sfminput`, dumpPath(s.id))
  }
  runs[s.id] = r
  verdicts.push({ id: s.id, ...judge(r, baseline.sets[s.id], { stages: s.stages, changed: args.changed }) })
}

if (!args.build) await rm(buildDir, { recursive: true, force: true })

const pass = verdicts.every((v) => v.pass)
const title =
  `Gate at ${sha.slice(0, 7)}${dirty ? ' (uncommitted changes)' : ''}` +
  `${args.changed ? `, changed from ${args.changed}` : ''}${args.with ? `, with ${args.with}` : ''}`
const text = `${title}\n${report(verdicts, { changed: args.changed })}`
console.log(`\n${text}`)
await writeFile(join(out, 'gate.txt'), `${text}\n`)
await writeFile(
  join(out, 'gate.json'),
  JSON.stringify({ sha, dirty, pass, changed: args.changed ?? null, with: overlay, verdicts, runs }, null, 2),
)

// A full run is one that ran every default set as committed.
if (!args.only && asCommitted) {
  const ledger = join(resolve(repo, git('rev-parse', '--git-common-dir')), 'websfm-gate.log')
  const line = ledgerLine({
    ...{ sha, dirty, pass, out, changed: args.changed, baseline: args.baseline },
    unknown: verdicts.some((v) => v.unknown),
    at: new Date().toISOString(),
  })
  await appendFile(ledger, `${line}\n`)
}

if (writing) {
  if (args['add-environment'] && !pass) stop('not adding the environment: the gate failed')
  const entries = sets.map((s) => [
    s.id,
    baselineOf(baseline.sets[s.id], runs[s.id], {
      commit: sha,
      date: today(),
      stages: s.stages,
      environmentOnly: args['add-environment'],
    }),
  ])
  await writeFile(
    baselinePath,
    JSON.stringify({ sets: { ...baseline.sets, ...Object.fromEntries(entries) } }, null, 2) + '\n',
  )
  console.log(`baseline written: ${baselinePath}`)
  process.exit(0)
}
process.exit(pass ? 0 : 1)
