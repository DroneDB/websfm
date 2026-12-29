// One run on a Linux computer that belongs to others (README.md): the bench and the sampler
// beside it, until the bench ends, or the computer gets too warm or needs its memory, or its
// owner's work begins, or the control is gone.
//
//   node agent.mjs <run id>      with runs/<id>/job.json, inside the unit that limits it
//
// Its standard input stays open as long as the control is there. It leaves done.json.

import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import { BUSY } from './hosts.mjs'
import { notNow, tooWarm } from './limits.mjs'

const ROOT = join(import.meta.dirname, '../../../..')
const TREE = join(ROOT, 'runner')
const SAMPLER = join(TREE, 'scripts/bench/campaign/sampler.py')
const CHECK_MS = 1000
// How often Docker is asked for the owner's work.
const OWNER_MS = 5000
// Between the request to end and the end by force.
const END_MS = 20_000

const text = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const GB = 1e9

/** /proc/meminfo's value in bytes. */
const memory = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text('/proc/meminfo'))?.[1]) * 1024

// The processor time in seconds: of the whole computer, and of this unit.
function cpuSeconds(unit) {
  const [user, nice, system, , , irq, softirq] = text('/proc/stat').split('\n')[0].split(/\s+/).slice(1).map(Number)
  const all = (user + nice + system + irq + softirq) / 100
  return { all, own: Number(/usage_usec (\d+)/.exec(text(join(unit, 'cpu.stat')))?.[1] ?? NaN) / 1e6 }
}

const packageVersion = (name) => {
  try {
    return execFileSync('dpkg-query', ['-W', '-f', '${Version}', name], {
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString()
  } catch {
    return null
  }
}

/** The names of the owner's containers at work; throws when Docker does not say. */
const ownersWork = (begin) =>
  execFileSync('docker', ['ps', '--filter', `name=^/?${begin}`, '--format', '{{.Names}}'], { timeout: 10_000 })
    .toString()
    .split('\n')
    .filter(Boolean)

/** Why the computer is not free for a run now, or null. */
function refusal({ startBelowC, busyWith }) {
  const readings = startBelowC
    ? JSON.parse(execFileSync('python3', [SAMPLER, '--probe', '--window', '0'], { timeout: 30_000 }).toString())
    : null
  return notNow({ startBelowC, readings, work: busyWith ? ownersWork(busyWith) : [] })
}

/** The last whole line of the sampler's file. */
const lastSample = (file) => JSON.parse(text(file).split('\n').at(-2) ?? 'null')

async function main(id) {
  const dir = join(ROOT, 'runs', id)
  const job = JSON.parse(text(join(dir, 'job.json')))
  const { keepFreeGb, endAboveC, busyWith } = job.limits
  const refused = refusal(job.limits)
  if (refused) {
    console.log(`== ${refused}`)
    process.exit(BUSY)
  }
  const unit = join('/sys/fs/cgroup', text('/proc/self/cgroup').trim().split('::')[1])
  // The lock is this run's: whatever else is in these folders is of a run that is over.
  for (const other of existsSync(join(ROOT, 'runs')) ? readdirSync(join(ROOT, 'runs')) : [])
    rmSync(join(ROOT, 'runs', other, 'profile'), { recursive: true, force: true })
  const tmp = join(dir, 'tmp')
  mkdirSync(tmp, { recursive: true })

  const profile = join(dir, 'profile')
  const config = {
    ...job.config,
    images: join(ROOT, 'data', job.dataset),
    build: join(ROOT, 'builds', job.build),
    out: join(dir, 'run'),
    profile,
  }
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2))
  const cpus = os.cpus()
  const state = {
    cpu: cpus[0]?.model.trim() ?? null,
    threads: os.availableParallelism(),
    threadsOfComputer: cpus.length,
    ramBytes: os.totalmem(),
    freeRamBytes: memory('MemAvailable'),
    system: os.release(),
    graphicsDriver: packageVersion('mesa-vulkan-drivers'),
  }

  let reason = null
  let ending = null
  const kill = (child, signal) => {
    try {
      process.kill(-child.pid, signal)
    } catch {
      /* it has ended */
    }
  }
  const end = (why) => {
    if (reason) return
    reason = why
    console.log(`== ${why}: the run is ended`)
    kill(bench, 'SIGTERM')
    ending = setTimeout(() => kill(bench, 'SIGKILL'), END_MS)
  }
  process.stdin.on('end', () => end('the connection to the control ended')).resume()
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => end(s))
  process.stdout.on('error', () => {}) // the control is gone: standard input says so

  const log = createWriteStream(join(dir, 'console.log'))
  const samples = join(dir, 'samples.jsonl')
  const sampler = spawn(
    'python3',
    [SAMPLER, ...['--profile', profile, '--out', samples], ...(job.mode === 'time' ? ['--sensors-only'] : [])],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  )
  const startedAtMs = Date.now()
  const before = cpuSeconds(unit)
  const bench = spawn(
    process.execPath,
    [join(TREE, 'scripts/bench/websfm/run-bench.mjs'), '--config', join(dir, 'config.json')],
    {
      cwd: TREE,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        WEBSFM_BENCH_CHROME: join(ROOT, 'chrome/chrome'),
        TMPDIR: tmp,
        // Without the session's bus Chrome stays in this unit; with it, it moves to one of its own.
        DBUS_SESSION_BUS_ADDRESS: 'disabled:',
      },
    },
  )
  for (const stream of [bench.stdout, bench.stderr])
    stream.on('data', (d) => {
      log.write(d)
      process.stdout.write(d)
    })
  let freeRam = state.freeRamBytes
  const watch = setInterval(() => {
    freeRam = Math.min(freeRam, memory('MemAvailable'))
    if (freeRam < keepFreeGb * GB) end(`the computer has only ${(freeRam / GB).toFixed(1)} GB of free memory`)
    if (Date.now() - startedAtMs > job.maxMinutes * 60_000) end(`it took more than ${job.maxMinutes} minutes`)
    const warm = endAboveC && tooWarm({ endAboveC, sample: lastSample(samples), sinceMs: startedAtMs, now: Date.now() })
    if (warm) end(warm)
  }, CHECK_MS)
  const askOwner = busyWith
    ? setInterval(() => {
        try {
          const [work] = ownersWork(busyWith)
          if (work) end(`the owner's work began (${work})`)
        } catch (e) {
          end(`Docker does not say whether the owner's work goes on: ${e.message}`)
        }
      }, OWNER_MS)
    : null
  const { exit, signal } = await new Promise((done) => bench.on('close', (code, s) => done({ exit: code, signal: s })))
  clearInterval(watch)
  clearInterval(askOwner)
  clearTimeout(ending)
  const finishedAtMs = Date.now()
  const after = cpuSeconds(unit)
  sampler.kill('SIGTERM')
  await new Promise((done) => (sampler.exitCode == null ? sampler.on('close', done) : done()))
  kill(bench, 'SIGKILL') // what of its group outlived it
  await new Promise((done) => log.end(done))
  for (const folder of [profile, tmp, `${config.out}.downloads`])
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 })

  const events = text(join(unit, 'memory.events'))
  const seconds = (finishedAtMs - startedAtMs) / 1000
  const done = {
    ...{ startedAtMs, finishedAtMs, exit: exit ?? 1, signal, reason, state },
    lowestFreeRamBytes: freeRam,
    // Of the unit: the file cache counts in it too.
    unitPeakBytes: Number(text(join(unit, 'memory.peak'))) || null,
    outOfMemoryKills: Number(/^oom_kill (\d+)/m.exec(events)?.[1] ?? NaN),
    // Processors that others kept busy, as a mean over the run.
    otherCpus: Math.max(0, after.all - before.all - (after.own - before.own)) / seconds,
  }
  writeFileSync(join(dir, 'done.json'), JSON.stringify(done, null, 2))
  process.exit(done.exit || (reason ? 1 : 0))
}

await main(process.argv[2])
