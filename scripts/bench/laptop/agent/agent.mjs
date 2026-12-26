// One run on the laptop, started by the scheduled task in the desktop session:
//   node agent.mjs <run folder>/job.json
// It notes and sets the power scheme, starts the sampler (which keeps the machine awake) and
// the bench, and ends both when the run ends, when the workstation stops giving a sign of
// life, or when it asks to. Then it restores the scheme, deletes the browser's profile and
// its own task, and writes done.json.

import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { adapterCheck } from './shared.mjs'
import { ROOT, killRunBrowsers, killTree, removeTask, restoreScheme, setBalanced, writeAtomic } from './win.mjs'

const jobFile = process.argv[2]
const job = JSON.parse(readFileSync(jobFile, 'utf8'))
const dir = dirname(jobFile)
const file = (name) => join(dir, name)
// A wait that does not keep the process alive once nothing else does.
const sleep = (ms) => setTimeout(ms, null, { ref: false })
const age = (path) => (existsSync(path) ? Date.now() - statSync(path).mtimeMs : Infinity)

const alive = () => writeAtomic(file('agent.alive'), String(Date.now()))
const consoleFile = file('console.log')
const say = (text) => appendFileSync(consoleFile, `== laptop: ${text}\n`)

const tmp = join(ROOT, 'tmp')
const env = { ...process.env, TEMP: tmp, TMP: tmp, PYTHONDONTWRITEBYTECODE: '1' }

/** A child of the agent and the promise of its end. */
function start(exe, argv, log, options = {}) {
  const child = spawn(exe, argv, { stdio: ['ignore', log, log], windowsHide: true, env, ...options })
  const ended = new Promise((done) => {
    child.on('error', (e) => done({ exit: 1, signal: null, error: e.message }))
    child.on('close', (exit, signal) => done({ exit, signal }))
  })
  return { child, ended }
}

const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => null)])

const done = { startedAtMs: Date.now(), exit: 1, signal: null, reason: null, adapter: null, power: null }
alive()
const beat = setInterval(alive, 1000)
let log = null,
  sampler = null,
  bench = null
try {
  mkdirSync(tmp, { recursive: true })
  log = openSync(consoleFile, 'a')
  done.power = setBalanced()
  say(`power scheme ${done.power.set} (was ${done.power.former})`)
  const samples = file('samples.jsonl')
  sampler = start(
    job.python,
    [
      join(ROOT, 'agent', 'sampler.py'),
      ...['--profile', file('profile'), '--out', samples, '--stop-file', file('sampler.stop')],
      ...['--keep-awake', '--gpu', job.gpu],
      ...(job.mode === 'time' ? ['--sensors-only'] : []),
    ],
    log,
  )
  for (let i = 0; i < 100 && !(existsSync(samples) && statSync(samples).size); i++) await sleep(100)
  if (!existsSync(samples)) say('the sampler wrote nothing: this run has no samples')
  bench = start(
    process.execPath,
    [join(ROOT, 'tree', 'scripts', 'bench', 'websfm', 'run-bench.mjs'), '--config', file('config.json')],
    log,
    { cwd: join(ROOT, 'tree') },
  )
  const deadline = Date.now() + job.maxMinutes * 60_000
  for (;;) {
    const end = await within(bench.ended, 1000)
    if (!done.adapter) done.adapter = adapterCheck(readFileSync(consoleFile, 'utf8'), job.gpu)
    if (end) {
      Object.assign(done, { exit: end.exit ?? 1, signal: end.signal, reason: end.error ?? null })
      break
    }
    if (existsSync(file('cancel'))) done.reason = 'cancelled from the workstation'
    else if (age(file('heartbeat')) > job.heartbeatSeconds * 1000)
      done.reason = `no sign of the workstation for ${job.heartbeatSeconds} s`
    else if (Date.now() > deadline) done.reason = `longer than ${job.maxMinutes} minutes`
    else if (done.adapter && !done.adapter.ok) {
      done.reason = `asked for the ${job.gpu} GPU, got: ${done.adapter.text}`
      done.exit = 3
    } else continue
    break
  }
  if (done.adapter && !done.adapter.ok) done.exit = 3
} catch (e) {
  done.reason = e.message
} finally {
  if (done.reason) say(done.reason)
  if (bench && bench.child.exitCode === null && bench.child.signalCode === null) {
    killTree(bench.child.pid)
    await within(bench.ended, 10_000)
  }
  if (sampler) {
    writeAtomic(file('sampler.stop'), '')
    if (!(await within(sampler.ended, 10_000))) killTree(sampler.child.pid)
  }
  // Each step on its own: a failure of one must not leave the rest undone.
  const step = async (what, work) => {
    try {
      await work()
    } catch (e) {
      say(`${what} failed: ${e.message}`)
      done.exit ||= 1
      done.reason ??= `${what} failed`
    }
  }
  await step('closing the browser', () => {
    done.leftBrowsers = killRunBrowsers(dir)
  })
  const remove = (path) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  await step('removing the profile', () => remove(file('profile')))
  await step('removing the temporary files', () => remove(tmp))
  await step('restoring the power scheme', () => {
    const restored = restoreScheme()
    done.restored = restored
    say(`power scheme restored: ${restored?.active ?? 'nothing was noted'}`)
  })
  if (log !== null) closeSync(log)
  done.finishedAtMs = Date.now()
  clearInterval(beat)
  writeAtomic(file('done.json'), JSON.stringify(done))
  // Without stopping it: that would end this process.
  try {
    removeTask(job.task, { stop: false })
  } catch (e) {
    appendFileSync(consoleFile, `== laptop: the task ${job.task} was not removed: ${e.message}\n`)
  }
}
