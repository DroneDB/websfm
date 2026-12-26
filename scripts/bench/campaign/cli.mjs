// The way to start and read a campaign (README.md).
//
//   node scripts/bench/campaign/cli.mjs freeze <source tree> <build folder>
//   node scripts/bench/campaign/cli.mjs run <plan.json> [--dir <campaign folder>]
//   node scripts/bench/campaign/cli.mjs ratio <campaign folder | records.jsonl> [--limit 0.02] [--json]
//   node scripts/bench/campaign/cli.mjs verdict <campaign folder>… --class exact [--stage depth] [--json]
//   node scripts/bench/campaign/cli.mjs pairs <A/A campaign folder | records.jsonl> --limit 0.02
//
// `run` ends with 0 (done), 1 (failed) or 2 (not run: the night ended; start it again);
// `verdict` with 0 (accept), 1 (reject) or 2 (not proved).

import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { availableParallelism, constants, release } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { INPUTS, inputName, openInput, refuseStageBudgets } from '../inputs/inputs.mjs'
import { checkOut, EXP, expDir, repo } from '../lib/paths.mjs'
import { fileHash, machine, photoList } from '../lib/record.mjs'
import { checkSamePage, describeBuild, freeze } from './build.mjs'
import { runCampaign } from './campaign.mjs'
import { CLASSES, compare, judgeChange, METRICS, ratioOf } from './compare.mjs'
import { driverHash } from './driver.mjs'
import { createClockLock, releaseAtEnd } from './gpu-lock.mjs'
import { readPlan } from './plan.mjs'
import { appendRecord, pairsOf, readRecords } from './records.mjs'
import { createExecutor, removeProfiles, systemClock, systemSensors } from './run.mjs'
import { pairsNeeded } from './stats.mjs'

const CAMPAIGN = 'campaign.json'
const EXIT = { 'done': 0, 'failed': 1, 'not run': 2, 'accept': 0, 'reject': 1, 'not proved': 2 }

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const writeJson = (file, value) => {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n')
  renameSync(`${file}.tmp`, file)
}
const sysfs = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim() : null)

function powerMode() {
  const cpu = '/sys/devices/system/cpu/cpu0/cpufreq'
  const parts = [sysfs(`${cpu}/scaling_governor`), sysfs(`${cpu}/energy_performance_preference`)].filter(Boolean)
  return parts.join(' / ') || null
}

// The pairs a plan with "pairs": "auto" gets, from the variation of an A/A campaign.
function pairsFromAA({ records, limit, stage, metric }) {
  const r = ratioOf(pairsOf(readRecords(records)), stage, metric)
  if (r?.sd == null) throw new Error(`no ${stage} ${metric} pairs in ${records}`)
  const n = pairsNeeded(r.sd, limit)
  if (!n) throw new Error(`not proved: even 20 pairs cannot show ${limit} with an A/A variation of ${r.sd.toFixed(4)}`)
  return n
}

async function run(planFile, flags) {
  const plan = readPlan(readJson(planFile), repo)
  const config = readJson(plan.config)
  if (config.dev) throw new Error('a campaign runs frozen builds: remove "dev" from the bench config')
  if (!config.images) throw new Error(`no "images" in ${plan.config}`)
  const images = resolve(repo, config.images)

  const list = existsSync(EXP) ? readdirSync(EXP) : []
  const dir = checkOut(
    flags.dir ? resolve(flags.dir) : expDir(`campaign-${plan.name}`, { list }),
    'the campaign folder',
  )
  await mkdir(dir, { recursive: true })
  const stateFile = join(dir, CAMPAIGN)
  const earlier = existsSync(stateFile) ? readJson(stateFile) : null

  const builds = { A: describeBuild(plan.a.build), B: describeBuild(plan.b.build) }
  checkSamePage(builds)
  const driver = () => driverHash(plan.driver)
  const { sha256, files } = photoList(images, config) ?? {}
  if (!files) throw new Error(`no photos in ${images}`)
  // The input is read and its hash held to the manifest once, before the first run.
  if (plan.input) refuseStageBudgets(config, plan.config)
  const input = plan.input ? await openInput(INPUTS, plan.input) : null
  if (input && input.manifest.dataset?.sha256 !== sha256)
    throw new Error(`${plan.config} takes other photos than those the input was made from`)
  const inputRecord = input && {
    name: inputName(plan.input),
    version: plan.input.version,
    sha256: input.manifest.sha256,
  }
  // What must not change between the nights of one campaign.
  const fixed = {
    mode: plan.mode,
    proof: plan.proof,
    driver: driver(),
    followApp: plan.followApp,
    config: fileHash(plan.config),
    dataset: sha256,
    gpuClockMHz: plan.gpuClockMHz,
    ...Object.fromEntries(
      ['a', 'b'].map((k) => [
        k,
        { build: builds[k.toUpperCase()].contentSha256, args: plan[k].args, env: plan[k].env },
      ]),
    ),
    ...(plan.pairs === 'auto' ? {} : { pairs: plan.pairs }),
    ...(input && { input: inputRecord }),
    ...(plan.variants && { variants: plan.variants }),
  }
  if (earlier)
    for (const [key, value] of Object.entries(fixed))
      if (JSON.stringify(value) !== JSON.stringify(key === 'pairs' ? earlier.pairs : earlier.fixed[key]))
        throw new Error(`"${key}" changed since the campaign in ${dir} began: start a new one (--dir)`)
  const pairs = earlier?.pairs ?? (plan.pairs === 'auto' ? pairsFromAA(plan.aa) : plan.pairs)

  const logFile = join(dir, 'campaign.log')
  const log = (text) => {
    const line = `${new Date().toLocaleString()}  ${text}`
    console.log(line)
    appendFileSync(logFile, line + '\n')
  }
  // The plan goes with the records: it says where the two builds are.
  const state = { name: plan.name, pairs, plan: readJson(planFile), fixed, state: 'running', reason: null }
  const save = (patch) => writeJson(stateFile, Object.assign(state, patch, { updatedAt: new Date().toISOString() }))
  save()

  const children = new Set()
  const lock = createClockLock({ log })
  let interrupted = false
  let running = Promise.resolve()
  const killAll = (signal) => children.forEach((c) => c.kill(signal))
  releaseAtEnd(lock, async (signal) => {
    const code = 128 + constants.signals[signal]
    if (interrupted) {
      killAll('SIGKILL')
      process.exit(code)
    }
    interrupted = true
    killAll('SIGTERM')
    log(`${signal}: stopping`)
    // The run's own cleanup deletes its profile.
    await Promise.race([running.catch(() => {}), systemClock.sleep(20_000)])
    killAll('SIGKILL')
    save({ state: 'interrupted', reason: signal })
    process.exit(code)
  })
  // A closed terminal must not end the campaign before it has released the clock.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})

  lock.repair()
  await removeProfiles(dir)
  log(`campaign ${plan.name}: ${plan.mode}, ${pairs} pairs, ${dir}`)
  const execute = createExecutor({ plan, dir, images, input, children })
  const about = {
    campaign: plan.name,
    driver: fixed.driver,
    followApp: plan.followApp,
    config: { name: basename(plan.config), sha256: fixed.config },
    dataset: {
      name: plan.dataset?.name ?? basename(images),
      files,
      sha256,
      variant: plan.dataset?.variant ?? null,
      role: plan.dataset?.role ?? null,
    },
    input: inputRecord,
    builds: {
      A: { ...builds.A, flags: plan.a.args, env: plan.a.env },
      B: { ...builds.B, flags: plan.b.args, env: plan.b.env },
    },
    environment: {
      computer: plan.computer,
      limitedProfile: plan.limitedProfile ?? null,
      machineProfileHash: null,
      threads: availableParallelism(),
      ramLimitBytes: plan.ramLimitBytes ?? null,
      memoryBudgetGb: config.memBudgetGb ?? null,
      memoryBudgetScope: config.memBudgetScope ?? null,
      // Of the input's depth maps; a run that computes its own records that (campaign.mjs).
      ...(input && { maxDim: input.manifest.maxDim }),
      detail: plan.detail ?? config.depth?.quality ?? null,
      meshQuality: plan.meshQuality ?? null,
      driver: machine().driver,
      kernel: release(),
      powerMode: powerMode(),
    },
  }
  try {
    const end = await runCampaign({
      plan: { ...plan, pairs },
      about,
      records: readRecords(dir),
      append: (record) => appendRecord(dir, record),
      clock: systemClock,
      sensors: systemSensors,
      lock,
      execute: (r) => (running = execute(r)),
      log,
      driver,
      aborted: () => interrupted,
    })
    save(end)
    log(`${end.state}${end.reason ? `: ${end.reason}` : ''}`)
    process.exitCode = EXIT[end.state]
  } catch (e) {
    if (interrupted) return // the signal handler ends the process
    save({ state: 'failed', reason: e.message })
    log(`failed: ${e.message}`)
    process.exitCode = 1
  }
}

const fixed = (v) => (v == null ? '-' : v.toFixed(4))

// The records of a campaign; an error when there are none.
function recordsOf(path) {
  const records = readRecords(path)
  if (!records.length) throw new Error(`no run records (schema 2) in ${path}`)
  return records
}

function ratio(path, flags) {
  const report = compare(recordsOf(path), { limit: flags.limit ? Number(flags.limit) : undefined })
  if (flags.json) return console.log(JSON.stringify(report, null, 2))
  console.log(`${report.campaign} (${report.mode}): ${report.pairs} of ${report.planned} pairs, ratio B/A, 95 %`)
  for (const r of report.rows)
    console.log(
      `${r.stage.padEnd(14)} ${r.metric.padEnd(15)} ${fixed(r.ratio)}  [${fixed(r.low)}, ${fixed(r.high)}]  ` +
        `n=${r.pairs}  ${r.information ? 'information' : r.verdict}`,
    )
  const digests = Object.entries(report.digests)
  if (digests.length) console.log(`digests: ${digests.map(([stage, state]) => `${stage} ${state}`).join(', ')}`)
  for (const f of report.failures)
    console.log(`run ${f.seq} (${f.side}${f.warmup ? ', warm-up' : ''}): ${f.state}: ${f.reason}`)
}

function verdict(paths, flags) {
  if (!flags.class) throw new Error(`verdict needs --class: ${Object.keys(CLASSES).join(', ')}`)
  const result = judgeChange(paths.map(recordsOf), { kind: flags.class, stage: flags.stage })
  if (flags.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`${result.verdict.toUpperCase()} (class ${flags.class})`)
    for (const text of result.reasons) console.log(`- ${text}`)
    for (const text of result.notes) console.log(`  ${text}`)
  }
  process.exitCode = EXIT[result.verdict]
}

function pairsFor(path, flags) {
  const limit = Number(flags.limit)
  if (!(limit > 0)) throw new Error('pairs needs --limit, the change to be shown (0.02 = 2 %)')
  const records = readRecords(path)
  const pairs = pairsOf(records)
  if (pairs.length < 2) throw new Error(`no complete block in ${path}`)
  const stages = [...new Set(pairs.flatMap(({ a }) => Object.keys(a.stages))), 'total']
  for (const stage of stages)
    for (const metric of Object.keys(METRICS[records[0].mode])) {
      const r = ratioOf(pairs, stage, metric)
      if (r?.sd == null) continue
      const n = pairsNeeded(r.sd, limit)
      console.log(`${stage.padEnd(14)} ${metric.padEnd(15)} sd ${fixed(r.sd)}  pairs ${n ?? 'not proved'}`)
    }
}

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(['dir', 'limit', 'class', 'stage'].map((k) => [k, { type: 'string' }])),
    json: { type: 'boolean' },
  },
})
const [verb, first, second] = positionals
const verbs = {
  freeze: () => console.log(JSON.stringify(freeze(first, second), null, 2)),
  run: () => run(first, flags),
  ratio: () => ratio(first, flags),
  verdict: () => verdict(positionals.slice(1), flags),
  pairs: () => pairsFor(first, flags),
}
if (!verbs[verb] || !first || (verb === 'freeze' && !second)) {
  console.error(
    'usage: freeze <tree> <build> | run <plan.json> [--dir d] | ratio <dir> [--limit x] | verdict <dir>… --class c | pairs <dir>',
  )
  process.exit(1)
}
try {
  await verbs[verb]()
} catch (e) {
  console.error(e.message)
  process.exitCode = 1
}
