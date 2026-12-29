#!/usr/bin/env node
// Run the bench on the Windows laptop over SSH and collect its record (README.md).
//
//   node scripts/bench/laptop/cli.mjs run --config <json> --build <frozen build>
//        --gpu nvidia|amd|intel --out <folder> [--mode memory|time] [--stages <list>]
//        [--limit <n>] [--stallMinutes <n>] [--maxMinutes <n>] [--headed]
//   node scripts/bench/laptop/cli.mjs collect <run id> --out <folder>
//   node scripts/bench/laptop/cli.mjs state | repair | clean [--force]
//
// `--on <name>`: another Windows computer than the laptop (README.md).
// `run` ends as run-bench.mjs does: 0 done, 3 wrong backend (or adapter), 1 anything else; so
// does `collect`, for a record that a run left on the laptop.
// `repair` and `clean` end with 1 when they left something.

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { describeBuild } from '../campaign/build.mjs'
import { moduleFiles } from '../campaign/driver.mjs'
import { appendRecord, parseLines } from '../campaign/records.mjs'
import { repo } from '../lib/paths.mjs'
import { photoList } from '../lib/record.mjs'
import { manifest } from './agent/manifest.mjs'
import { copyPlan, datasetName, laptopConfig, onLaptop, putBatch, sftpPath, sftpQuote } from './job.mjs'
import { refuseGpuRun } from './noGpuRuns.mjs'
import { laptopRecord, lostRun, runExit } from './record.mjs'
import { ctl, hold, laptopHost, remoteManifests, sftp, watch } from './ssh.mjs'

const AGENT = join(import.meta.dirname, 'agent')
// The agent ends a run without a sign of this computer for so long, and is itself ended when it
// has not ended a cancelled run after so long.
const HEARTBEAT_SECONDS = 45
const ANSWER_SECONDS = 60
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP']

const say = (text) => console.log(`== ${text}`)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`

/** The files the bench needs from this tree to run a frozen build, by manifest. */
async function treeManifest() {
  const runner = join(repo, 'scripts/bench/websfm/run-bench.mjs')
  const files = [...moduleFiles([runner]), join(repo, 'package.json'), join(repo, 'package-lock.json')]
  const all = {}
  for (const file of files) {
    const bytes = readFileSync(file)
    all[relative(repo, file).replaceAll('\\', '/')] = {
      size: bytes.length,
      sha256: sha256(bytes),
    }
  }
  return all
}

/** Make the laptop's folders equal to this computer's: only what differs is sent. */
async function copy(laptop, folders) {
  const where = Object.fromEntries(Object.entries(folders).map(([k, f]) => [k, { dir: f.to, skip: f.skip }]))
  const there = await remoteManifests(laptop, where)
  for (const [key, f] of Object.entries(folders)) {
    const { put, remove } = copyPlan(f.files, there[key])
    const bytes = put.reduce((sum, name) => sum + f.files[name].size, 0)
    if (put.length) await sftp(laptop, putBatch(f.from, f.to, put))
    // Only after the agent is there can it delete; its own folder has nothing to delete then.
    if (remove.length) await ctl(laptop, 'prune', belowRoot(f.to), JSON.stringify(remove))
    say(`copy ${key}: ${put.length} of ${Object.keys(f.files).length} files (${mb(bytes)}), ${remove.length} removed`)
  }
  const after = await remoteManifests(laptop, where)
  for (const [key, f] of Object.entries(folders))
    if (copyPlan(f.files, after[key]).put.length) throw new Error(`the copy of ${key} is not equal after sending`)
}

const belowRoot = (windowsPath) => windowsPath.slice(onLaptop().length + 1)

/**
 * The laptop for ssh.mjs, with this computer's agent on it. Its folder has the hash of its
 * content as name, so a run that goes on keeps the code it began with. → { laptop, files }
 */
async function withAgent(host) {
  const files = await manifest(AGENT, ['__pycache__'])
  const agent = sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)))).slice(0, 16)
  const laptop = { ...host, agent }
  await copy(laptop, { agent: { from: AGENT, to: onLaptop('agent', agent), files } })
  return { laptop, files }
}

/** The laptop's files of a run, each equal to the laptop's by size and hash. */
async function collect(laptop, id, out) {
  const dir = onLaptop('runs', id)
  const skip = ['profile', 'heartbeat', 'agent.alive', 'sampler.stop', 'cancel', 'job.json']
  const { files } = await remoteManifests(laptop, { files: { dir, skip } })
  const names = Object.keys(files)
  if (!names.length) throw new Error(`there is no run ${id} on the laptop`)
  for (const name of names) await mkdir(join(out, name, '..'), { recursive: true })
  await sftp(
    laptop,
    names.map((n) => `get ${sftpQuote(sftpPath(`${dir}\\${n.replaceAll('/', '\\')}`))} ${sftpQuote(join(out, n))}`),
  )
  const here = await manifest(out)
  const wrong = copyPlan(files, here).put
  if (wrong.length) throw new Error(`not equal after the copy back: ${wrong.join(', ')} (kept on the laptop)`)
  say(`collected ${names.length} files, hashes equal`)
}

/**
 * Write the record of a collected run, from its files alone. → how the run ended
 * @param {string | null} failure why it has no result, when that is known here
 */
function recordRun(out, failure = null) {
  const text = (file) => (existsSync(join(out, file)) ? readFileSync(join(out, file), 'utf8') : '')
  const json = (file) => (text(file) ? JSON.parse(text(file)) : null)
  const about = json('about.json')
  const samples = parseLines(text('samples.jsonl'))
  const done =
    json('done.json') ??
    lostRun(about, samples, text('console.log'), failure ?? 'the agent on the laptop ended without a result')
  const logTail = done.exit === 0 ? '' : text('console.log').trim().slice(-500)
  const record = laptopRecord({
    ...about,
    config: json('config.json'),
    result: json('run.json'),
    done,
    samples,
    logTail,
  })
  appendRecord(out, record)
  say(`adapter: ${done.adapter?.text ?? 'none named'}; result: ${record.result.state}; record in ${out}`)
  if (record.result.reason) say(record.result.reason)
  if (record.environment.powerChanged) say('the power changed during the run: no time of it counts')
  return done
}

function emptyFolder(path) {
  if (!path) throw new Error('--out is required')
  const out = resolve(path)
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`)
  return out
}

const leftBehind = (id) =>
  `the run is in ${onLaptop('runs', id)} on the laptop: "collect ${id} --out <folder>" brings it back`

/** Bring back a run that is over and was left on the laptop. */
async function collectLeft(host, options, id) {
  if (!id) throw new Error('collect <run id> --out <folder>')
  const out = emptyFolder(options.out)
  const { laptop } = await withAgent(host)
  const lock = await hold(laptop, id)
  try {
    // Refuses while a run goes on, this one too.
    const { errors } = await ctl(laptop, 'repair', id)
    await collect(laptop, id, out)
    const done = recordRun(out)
    await ctl(laptop, 'remove', id)
    return runExit({ done, errors })
  } finally {
    await lock.free().catch((e) => say(e.message))
  }
}

async function run(host, options) {
  await refuseGpuRun(host.host)
  const { gpu, mode } = options
  for (const k of ['config', 'build', 'gpu']) if (!options[k]) throw new Error(`--${k} is required`)
  if (!['memory', 'time'].includes(mode)) throw new Error('--mode is memory or time')
  const out = emptyFolder(options.out)
  const cfg = JSON.parse(readFileSync(options.config, 'utf8'))
  const build = resolve(options.build)
  const made = describeBuild(build)
  const images = resolve(cfg.images ?? '')
  const set = Object.fromEntries(
    ['stages', 'limit', 'stallMinutes'].filter((k) => options[k] !== undefined).map((k) => [k, options[k]]),
  )
  const name = datasetName(images)
  const buildName = made.contentSha256.slice(0, 16)
  const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`
  const dir = onLaptop('runs', id)
  // Made before anything is copied: a config that cannot run stops here.
  const config = laptopConfig(cfg, {
    gpu,
    images: onLaptop('data', name),
    build: onLaptop('builds', buildName),
    out: `${dir}\\run`,
    profile: `${dir}\\profile`,
    headed: options.headed,
    set,
  })
  // Aborted, it ends the copy that goes on, and nothing more is copied or begun.
  const stop = new AbortController()
  // What a signal does: until the run begins it stops everything here, later the run (runHeld).
  const signals = { on: (signal) => stop.abort(new Error(`${signal}: the run did not begin`)) }
  const onSignal = (signal) => signals.on(signal)
  for (const s of SIGNALS) process.on(s, onSignal)
  try {
    const { laptop, files } = await withAgent({ ...host, signal: stop.signal })
    const lock = await hold(laptop, id)
    // Without its lock the run may not be alone.
    lock.lost.then((code) =>
      stop.abort(new Error(`the connection that keeps the laptop's lock ended (${code}): the run did not begin`)),
    )
    try {
      const run = { id, dir, out, build, made, images, name, buildName, config, agentFiles: files, signals }
      return await runHeld(laptop, options, run)
    } finally {
      await lock.free().catch((e) => say(e.message))
    }
  } finally {
    for (const s of SIGNALS) process.off(s, onSignal)
  }
}

/** The run itself, once the laptop is this run's alone. */
async function runHeld(
  laptop,
  { gpu, mode, ...options },
  { id, dir, out, build, made, images, name, buildName, config, agentFiles, signals },
) {
  // Before anything is copied, and again just before the start.
  if (laptop.busyWith) await ctl(laptop, 'free', laptop.busyWith)
  const tree = await treeManifest()
  const before = await ctl(laptop, 'repair', id)
  if (before.errors.length) throw new Error(`what an earlier run left cannot be undone: ${before.errors.join('; ')}`)
  if (before.removedTasks.length || before.killed || before.restored)
    say(`repaired what an earlier run left: ${JSON.stringify(before)}`)
  const photos = await manifest(images)
  await copy(laptop, {
    tree: { from: repo, to: onLaptop('tree'), files: tree, skip: ['node_modules'] },
    build: { from: build, to: onLaptop('builds', buildName), files: await manifest(build) },
    photos: { from: images, to: onLaptop('data', name), files: photos },
  })
  if ((await ctl(laptop, 'install')).installed) say('npm ci: the packages of the bench are installed')
  const state = await ctl(laptop, 'state')
  if (!state.acPower) say('the laptop is on its battery: no time of this run counts')

  const about = {
    computer: laptop.computer,
    gpu,
    mode,
    agent: laptop.agent,
    driver: sha256(JSON.stringify([tree, agentFiles])),
    build: made,
    dataset: { name, ...(({ files, sha256 }) => ({ files, sha256 }))(photoList(images, config)) },
    state,
    startedAtMs: Date.now(),
  }
  const job = {
    gpu,
    mode,
    busyWith: laptop.busyWith,
    maxMinutes: Number(options.maxMinutes ?? 360),
    heartbeatSeconds: HEARTBEAT_SECONDS,
    answerSeconds: ANSWER_SECONDS,
  }

  let interrupted = null,
    over = false,
    watching = null
  const ending = { ...laptop, detached: true, signal: undefined }
  try {
    await mkdir(out, { recursive: true })
    const staging = join(out, '.send')
    await mkdir(staging)
    const sent = { 'config.json': config, 'job.json': job, 'about.json': about }
    for (const [file, value] of Object.entries(sent))
      await writeFile(join(staging, file), JSON.stringify(value, null, 2))
    await sftp(laptop, putBatch(staging, dir, Object.keys(sent)))
    await rm(staging, { recursive: true })
    laptop.signal.throwIfAborted()
  } catch (e) {
    await rm(out, { recursive: true, force: true })
    await ctl(ending, 'remove', id).catch((e2) => say(`${dir} may be left on the laptop: ${e2.message}`))
    throw e
  }
  signals.on = (signal) => {
    if (interrupted || over) return say(`${signal}: the run is being ended and collected, this takes a moment`)
    interrupted = signal
    say(`${signal}: cancelling the run on the laptop`)
    watching?.child.kill()
  }
  // Until the run is off the laptop: each command from here on ends by itself, whatever the
  // terminal sends.
  try {
    let failure = null
    try {
      await ctl(ending, 'start', id)
      say(`run ${id} started in the desktop session (${gpu})`)
    } catch (e) {
      failure = e.message
      say(failure)
    }
    if (!interrupted && !failure) {
      watching = watch(laptop, id, (text) => process.stdout.write(text))
      const code = await watching.ended
      if (code !== 0 && !interrupted) say(`the connection to the run ended (${code})`)
    }
    // A run that is over only gets its folder read; one that is not is cancelled.
    over = true
    const { done: finished, repair } = await ctl(ending, 'cancel', id)
    if (repair.restored || repair.killed) say(`ended on the laptop: ${JSON.stringify(repair)}`)
    for (const e of repair.errors) say(`NOT cleaned up on the laptop: ${e} ("repair" tries again)`)
    if (!finished) say('the run has no result: what there is of it is collected')
    await collect(ending, id, out)
    const done = recordRun(out, failure)
    await ctl(ending, 'remove', id)
    return runExit({ done, errors: repair.errors, interrupted })
  } catch (e) {
    throw new Error(`${e.message}\n== ${leftBehind(id)}`, { cause: e })
  }
}

/** One command of the agent whose answer is printed. */
const told =
  (command, failed, argument = () => undefined) =>
  async (host, options) => {
    const { laptop } = await withAgent(host)
    const answer = await ctl(laptop, command, argument(options))
    console.log(JSON.stringify(answer, null, 2))
    return failed(answer) ? 1 : 0
  }

const commands = {
  run,
  collect: collectLeft,
  state: told('state', () => false),
  repair: told('repair', (answer) => answer.errors.length > 0),
  clean: told(
    'clean',
    (answer) => answer.errors.length > 0 || answer.left !== null,
    ({ force }) => (force ? 'force' : undefined),
  ),
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(
      ['on', 'config', 'build', 'gpu', 'out', 'stages', 'limit', 'stallMinutes', 'maxMinutes'].map((k) => [
        k,
        { type: 'string' },
      ]),
    ),
    mode: { type: 'string', default: 'memory' },
    headed: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
  },
})
// A terminal that is gone must not end the run's end.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {})
try {
  const command = commands[positionals[0]]
  if (!command) throw new Error(`commands: ${Object.keys(commands).join(', ')}`)
  process.exitCode = await command(laptopHost(values.on), values, positionals[1])
} catch (e) {
  console.error(`== ${e.message}`)
  process.exitCode = 1
}
