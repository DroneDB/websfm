#!/usr/bin/env node
// Run the bench on a Linux computer without a screen over SSH and collect its record (README.md).
//
//   node scripts/bench/hosts/cli.mjs run --on <name> --config <json> --build <frozen build> --out <folder>
//        [--mode memory|time] [--stages <list>] [--limit <n>] [--memBudgetGb <n>] [--stallMinutes <n>]
//        [--maxMinutes <n>]
//   node scripts/bench/hosts/cli.mjs collect --on <name> --out <folder> <run id>
//
// Ends as run-bench.mjs does: 0 done, 3 wrong backend, 1 anything else; 75 when no run began, as
// another one goes on, the computer is too warm or its owner's work goes on.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { describeBuild } from '../campaign/build.mjs'
import { appendRecord, parseLines } from '../campaign/records.mjs'
import { manifest } from '../laptop/agent/manifest.mjs'
import { copyPlan, datasetName } from '../laptop/job.mjs'
import { treeManifest } from '../lib/benchTree.mjs'
import { refuseGpuRun } from '../lib/otherComputers.mjs'
import { repo } from '../lib/paths.mjs'
import { photoList } from '../lib/record.mjs'
import { BUSY, ROOT, guestCommand, hostNamed, shellWords } from './hosts.mjs'
import { hostRecord } from './record.mjs'

const SSH = [
  'ssh',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=5',
  '-o',
  'ServerAliveCountMax=6',
]
const NODE = `${ROOT}/node/bin/node`
const AGENT = ['scripts/bench/hosts/agent.mjs', 'scripts/bench/hosts/list.mjs', 'scripts/bench/campaign/sampler.py']
// Keys that name a file on this computer, which the other would not have.
const LOCAL_PATHS = ['video', 'dev', 'hist', 'reference', 'openProject', 'colmap']

const runnerFiles = () => treeManifest(AGENT)

const say = (text) => console.log(`== ${text}`)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/** A program to its end. → its output; throws when it fails. */
function call(exe, argv, { input = '' } = {}) {
  return new Promise((done, fail) => {
    // In a session of its own: Ctrl+C is for the run, whose end these commands belong to.
    const child = spawn(exe, argv, { stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let out = '',
      err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', fail)
    child.on('close', (code) =>
      code === 0 ? done(out) : fail(new Error(`${exe} failed (${code}): ${err.trim().slice(-600)}`)),
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}
const onHost = (host, words) => call(SSH[0], [...SSH.slice(1), host.host, shellWords(words)])
const rsync = (argv, options) => call('rsync', ['-a', '--checksum', '-e', SSH.join(' '), ...argv], options)

/** The bench's own files there: only what differs by its checksum goes. */
async function sendRunner(host, tree) {
  await onHost(host, ['mkdir', '-p', `${ROOT}/runner`])
  await rsync(['--files-from=-', `${repo}/`, `${host.host}:${ROOT}/runner/`], { input: Object.keys(tree).join('\n') })
}

/** Send what a run needs. */
async function send(host, { tree, build, buildName, images, dataset, id, job }, out) {
  const folders = [`builds/${buildName}`, `data/${dataset}`, `runs/${id}`]
  await onHost(host, ['mkdir', '-p', ...folders.map((f) => `${ROOT}/${f}`)])
  await sendRunner(host, tree)
  await rsync(['--delete', `${build}/`, `${host.host}:${ROOT}/builds/${buildName}/`])
  await rsync(['--delete', `${images}/`, `${host.host}:${ROOT}/data/${dataset}/`])
  const file = join(out, 'job.json')
  await writeFile(file, JSON.stringify(job, null, 2))
  await rsync([file, `${host.host}:${ROOT}/runs/${id}/job.json`])
}

/** The packages of the bench, installed again only for another lock file. */
async function packages(host, lock) {
  const stamp = `${ROOT}/runner/node_modules/.bench-lock`
  if ((await onHost(host, ['cat', stamp]).catch(() => '')).trim() === lock) return
  say('npm ci: installing the packages of the bench')
  await onHost(host, [
    'env',
    '-C',
    `${ROOT}/runner`,
    'PATH=../node/bin:/usr/bin:/bin',
    ...'npm ci --ignore-scripts --no-audit --no-fund --cache ../npm-cache'.split(' '),
  ])
  await call(SSH[0], [...SSH.slice(1), host.host, `cat > ${stamp}`], { input: lock })
  await onHost(host, ['rm', '-rf', `${ROOT}/npm-cache`])
}

/** The run's files here, each equal to the one there by size and hash; then its folder goes. */
async function collect(host, id, out) {
  const from = `${ROOT}/runs/${id}`
  const list = [NODE, `${ROOT}/runner/scripts/bench/hosts/list.mjs`, from]
  const there = JSON.parse(await onHost(host, list))
  await rsync(['--exclude=profile', '--exclude=tmp', `${host.host}:${from}/`, `${out}/`])
  const wrong = copyPlan(there, await manifest(out)).put
  if (wrong.length) throw new Error(`not equal after the copy back: ${wrong.join(', ')} (kept in ${from})`)
  await onHost(host, ['rm', '-rf', from])
  say(`collected ${Object.keys(there).length} files, hashes equal`)
}

/** Write the record of a collected run from its files. → the exit code */
function record(host, out) {
  const text = (file) => (existsSync(join(out, file)) ? readFileSync(join(out, file), 'utf8') : '')
  const json = (file) => (text(file) ? JSON.parse(text(file)) : null)
  const made = hostRecord({
    computer: host.computer,
    job: json('job.json'),
    done: json('done.json'),
    config: json('config.json'),
    result: json('run.json'),
    samples: parseLines(text('samples.jsonl')),
    logTail: text('console.log').trim().slice(-500),
  })
  appendRecord(out, made)
  const { adapter } = made.environment
  say(
    `adapter: ${adapter ? `${adapter.vendor} ${adapter.architecture}` : 'none named'}; result: ${made.result.state}; record in ${out}`,
  )
  if (made.result.reason) say(made.result.reason)
  return made.result.state === 'ok' ? 0 : made.result.exit || 1
}

function emptyFolder(path) {
  if (!path) throw new Error('--out is required')
  const out = resolve(path)
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} is not empty`)
  return out
}

async function run(host, options) {
  refuseGpuRun(host.host)
  for (const k of ['config', 'build']) if (!options[k]) throw new Error(`--${k} is required`)
  if (!['memory', 'time'].includes(options.mode)) throw new Error('--mode is memory or time')
  const out = emptyFolder(options.out)
  const given = JSON.parse(readFileSync(options.config, 'utf8'))
  const local = LOCAL_PATHS.filter((k) => given[k] !== undefined)
  if (local.length) throw new Error(`a run on another computer cannot take ${local.join(', ')} from the config`)
  const build = resolve(options.build)
  const made = describeBuild(build)
  const images = resolve(given.images ?? '')
  const set = Object.fromEntries(
    ['stages', 'limit', 'stallMinutes'].flatMap((k) => (options[k] ? [[k, options[k]]] : [])),
  )
  const { procTrace: _p, keepBuild: _k, ...kept } = given
  const config = {
    ...kept,
    memBudgetGb: Number(options.memBudgetGb ?? host.memBudgetGb),
    memBudgetScope: 'tab',
    ...set,
    headed: false,
  }
  const photos = photoList(images, config)
  if (!photos) throw new Error(`no photos in ${images}`)
  if (photos.files > (host.maxPhotos ?? Infinity))
    throw new Error(`${photos.files} photos: a run there has at most ${host.maxPhotos} (--limit)`)
  const limits = Object.fromEntries(
    ['keepFreeGb', 'startBelowC', 'endAboveC', 'busyWith'].map((k) => [k, host[k] ?? null]),
  )
  const tree = runnerFiles()
  const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${process.pid}`
  const job = {
    mode: options.mode,
    config,
    dataset: datasetName(images),
    build: made.contentSha256.slice(0, 16),
    limits,
    maxMinutes: Number(options.maxMinutes ?? 360),
    // For the record.
    about: {
      gpu: host.gpu,
      driver: sha256(JSON.stringify(tree)),
      build: made,
      dataset: {
        name: datasetName(images),
        files: photos.files,
        sha256: photos.sha256,
      },
      limits: { cpus: host.cpus, memoryGb: host.memoryGb, ...limits },
    },
  }
  await mkdir(out, { recursive: true })
  await send(host, { tree, build, buildName: job.build, images, dataset: job.dataset, id, job }, out)
  await packages(host, tree['package-lock.json'].sha256)

  const command = guestCommand(host, `websfm-bench-${id}`, [NODE, `${ROOT}/runner/scripts/bench/hosts/agent.mjs`, id])
  say(`run ${id} (${host.computer})`)
  const child = spawn(SSH[0], [...SSH.slice(1), host.host, shellWords(command)], {
    stdio: ['pipe', 'inherit', 'inherit'],
    detached: true,
  })
  child.stdin.on('error', () => {})
  const onSignal = (signal) => {
    say(`${signal}: the run is being ended and collected`)
    child.stdin.end() // the agent ends the run when its control is gone
  }
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, onSignal)
  const code = await new Promise((done) => child.on('close', (c) => done(c ?? 255)))
  if (code === BUSY) {
    await onHost(host, ['rm', '-rf', `${ROOT}/runs/${id}`])
    await rm(out, { recursive: true })
    say('no run began: the reason is above, or another run goes on there')
    return BUSY
  }
  try {
    await collect(host, id, out)
  } catch (e) {
    throw new Error(
      `${e.message}\n== the run is in ${ROOT}/runs/${id} there: "collect --out <folder> ${id}" brings it back`,
      { cause: e },
    )
  }
  return record(host, out)
}

const commands = {
  run,
  async collect(host, options, id) {
    if (!/^[\w-]+$/.test(id ?? '')) throw new Error('collect --on <name> --out <folder> <run id>')
    const out = emptyFolder(options.out)
    await mkdir(out, { recursive: true })
    await sendRunner(host, runnerFiles())
    await collect(host, id, out)
    return record(host, out)
  },
}

const names = ['on', 'config', 'build', 'out', 'stages', 'limit', 'memBudgetGb', 'stallMinutes', 'maxMinutes']
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    ...Object.fromEntries(names.map((k) => [k, { type: 'string' }])),
    mode: { type: 'string', default: 'memory' },
  },
})
try {
  const command = commands[positionals[0]]
  if (!command) throw new Error(`commands: ${Object.keys(commands).join(', ')}`)
  process.exitCode = await command(hostNamed(values.on), values, positionals[1])
} catch (e) {
  console.error(`== ${e.message}`)
  process.exitCode = 1
}
