#!/usr/bin/env node
// Run the bench on the Windows laptop over SSH and collect its record (README.md).
//
//   node scripts/bench/laptop/cli.mjs run --config <json> --build <frozen build>
//        --gpu nvidia|amd --out <folder> [--mode memory|time] [--stages <list>]
//        [--limit <n>] [--stallMinutes <n>] [--maxMinutes <n>] [--headed]
//   node scripts/bench/laptop/cli.mjs state | repair | clean
//
// `run` ends as run-bench.mjs does: 0 done, 3 wrong backend (or adapter), 1 anything else.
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
import { laptopRecord, runExit } from './record.mjs'
import { ctl, hold, laptopHost, remoteManifests, sftp, watch } from './ssh.mjs'

const AGENT = join(import.meta.dirname, 'agent')
const HEARTBEAT_SECONDS = 45

const say = (text) => console.log(`== ${text}`)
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
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  }
  return all
}

/** Make the laptop's folders equal to this computer's: only what differs is sent. */
async function copy(host, folders) {
  const where = Object.fromEntries(Object.entries(folders).map(([k, f]) => [k, { dir: f.to, skip: f.skip }]))
  const there = await remoteManifests(host, where)
  for (const [key, f] of Object.entries(folders)) {
    const { put, remove } = copyPlan(f.files, there[key])
    const bytes = put.reduce((sum, name) => sum + f.files[name].size, 0)
    if (put.length) await sftp(host, putBatch(f.from, f.to, put))
    // Only after the agent is there can it delete; its own folder has nothing to delete then.
    if (remove.length) await ctl(host, 'prune', belowRoot(f.to), JSON.stringify(remove))
    say(`copy ${key}: ${put.length} of ${Object.keys(f.files).length} files (${mb(bytes)}), ${remove.length} removed`)
  }
  const after = await remoteManifests(host, where)
  for (const [key, f] of Object.entries(folders))
    if (copyPlan(f.files, after[key]).put.length) throw new Error(`the copy of ${key} is not equal after sending`)
}

const belowRoot = (windowsPath) => windowsPath.slice(onLaptop().length + 1)

const agentFolder = async () => ({
  agent: { from: AGENT, to: onLaptop('agent'), files: await manifest(AGENT, ['__pycache__']) },
})

/** The laptop's files of a run, each equal to the laptop's by size and hash. */
async function collect(host, id, out) {
  const dir = onLaptop('runs', id)
  const skip = ['profile', 'heartbeat', 'agent.alive', 'sampler.stop', 'cancel', 'job.json']
  const { files } = await remoteManifests(host, { files: { dir, skip } })
  const names = Object.keys(files)
  for (const name of names) await mkdir(join(out, name, '..'), { recursive: true })
  if (names.length)
    await sftp(
      host,
      names.map((n) => `get ${sftpQuote(sftpPath(`${dir}\\${n.replaceAll('/', '\\')}`))} ${sftpQuote(join(out, n))}`),
    )
  const here = await manifest(out)
  const wrong = copyPlan(files, here).put
  if (wrong.length) throw new Error(`not equal after the copy back: ${wrong.join(', ')} (kept on the laptop)`)
  say(`collected ${names.length} files, hashes equal`)
}

async function run(host, options) {
  const { gpu, mode } = options
  for (const k of ['config', 'build', 'gpu', 'out']) if (!options[k]) throw new Error(`--${k} is required`)
  if (!['memory', 'time'].includes(mode)) throw new Error('--mode is memory or time')
  const out = resolve(options.out)
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`)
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
  await copy(host, await agentFolder())
  const free = await hold(host, id)
  try {
    return await runHeld(host, options, { id, dir, out, build, made, images, name, buildName, config })
  } finally {
    await free().catch((e) => say(e.message))
  }
}

/** The run itself, once the laptop is this run's alone. */
async function runHeld(
  host,
  { gpu, mode, ...options },
  { id, dir, out, build, made, images, name, buildName, config },
) {
  const tree = await treeManifest()
  const agent = await agentFolder()
  const before = await ctl(host, 'repair', id)
  if (before.errors.length) throw new Error(`what an earlier run left cannot be undone: ${before.errors.join('; ')}`)
  if (before.removedTasks.length || before.killed || before.restored)
    say(`repaired what an earlier run left: ${JSON.stringify(before)}`)
  const photos = await manifest(images)
  await copy(host, {
    tree: { from: repo, to: onLaptop('tree'), files: tree, skip: ['node_modules'] },
    build: { from: build, to: onLaptop('builds', buildName), files: await manifest(build) },
    photos: { from: images, to: onLaptop('data', name), files: photos },
  })
  if ((await ctl(host, 'install')).installed) say('npm ci: the packages of the bench are installed')
  const state = await ctl(host, 'state')
  if (!state.acPower) say('the laptop is on its battery: no time of this run counts')

  let interrupted = null,
    watching = null
  const onSignal = (signal) => {
    interrupted ??= signal
    say(`${signal}: cancelling the run on the laptop`)
    watching?.child.kill()
  }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, onSignal)

  await mkdir(out, { recursive: true })
  const staging = join(out, '.send')
  const maxMinutes = Number(options.maxMinutes ?? 360)
  await mkdir(staging)
  await writeFile(join(staging, 'config.json'), JSON.stringify(config, null, 2))
  await writeFile(
    join(staging, 'job.json'),
    JSON.stringify({ gpu, mode, maxMinutes, heartbeatSeconds: HEARTBEAT_SECONDS }),
  )
  await sftp(host, putBatch(staging, dir, ['config.json', 'job.json']))
  await rm(staging, { recursive: true })

  let started = false,
    done = null,
    errors = []
  try {
    if (!interrupted) {
      started = true
      await ctl(host, 'start', id)
      say(`run ${id} started in the desktop session (${gpu})`)
    }
    if (!interrupted) {
      watching = watch(host, id, (text) => process.stdout.write(text))
      const code = await watching.ended
      if (code !== 0 && !interrupted) say(`the connection to the run ended (${code})`)
    }
  } finally {
    if (started) {
      // A run that is over only gets its folder read; one that is not is cancelled.
      const answer = await ctl(host, 'cancel', id).catch((e) => {
        throw new Error(
          `${e.message}\n== without this end, the laptop ends the run by itself after ${HEARTBEAT_SECONDS} s; "repair" does what is left`,
        )
      })
      done = answer.done
      errors = answer.repair.errors
      if (answer.repair.restored || answer.repair.killed) say(`ended on the laptop: ${JSON.stringify(answer.repair)}`)
      for (const e of errors) say(`NOT cleaned up on the laptop: ${e} ("repair" tries again)`)
    }
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(s, onSignal)
  }
  if (!started) {
    await ctl(host, 'remove', id)
    return 1
  }
  if (!done) {
    say(`no result: the run folder stays on the laptop as runs\\${id}`)
    return 1
  }
  await collect(host, id, out)
  await ctl(host, 'remove', id)

  const text = (file) => (existsSync(join(out, file)) ? readFileSync(join(out, file), 'utf8') : '')
  const result = text('run.json') ? JSON.parse(text('run.json')) : null
  const driver = createHash('sha256')
    .update(JSON.stringify([tree, agent.agent.files]))
    .digest('hex')
  const record = laptopRecord({
    done,
    result,
    samples: parseLines(text('samples.jsonl')),
    config,
    build: made,
    dataset: { name, ...(({ files, sha256 }) => ({ files, sha256 }))(photoList(images, config)) },
    state,
    gpu,
    mode,
    driver,
    logTail: done.exit === 0 ? '' : text('console.log').trim().slice(-500),
  })
  appendRecord(out, record)
  say(`adapter: ${done.adapter?.text ?? 'none named'}; result: ${record.result.state}; record in ${out}`)
  if (record.result.reason) say(record.result.reason)
  if (record.environment.powerChanged) say('the power changed during the run: no time of it counts')
  return runExit({ done, errors, interrupted })
}

/** One command of the agent whose answer is printed. */
const told = (command, failed) => async (host) => {
  await copy(host, await agentFolder())
  const answer = await ctl(host, command)
  console.log(JSON.stringify(answer, null, 2))
  return failed(answer) ? 1 : 0
}

const commands = {
  run,
  state: told('state', () => false),
  repair: told('repair', (answer) => answer.errors.length > 0),
  clean: told('clean', (answer) => answer.errors.length > 0 || answer.left !== null),
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(
      ['config', 'build', 'gpu', 'out', 'stages', 'limit', 'stallMinutes', 'maxMinutes'].map((k) => [
        k,
        { type: 'string' },
      ]),
    ),
    mode: { type: 'string', default: 'memory' },
    headed: { type: 'boolean', default: false },
  },
})
try {
  const command = commands[positionals[0]]
  if (!command) throw new Error(`commands: ${Object.keys(commands).join(', ')}`)
  process.exitCode = await command(laptopHost(), values)
} catch (e) {
  console.error(`== ${e.message}`)
  process.exitCode = 1
}
