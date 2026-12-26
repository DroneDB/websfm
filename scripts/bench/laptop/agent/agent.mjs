// One run on the laptop, started by the scheduled task in the desktop session:
//   node agent.mjs <run folder>/job.json
// It notes and sets the power scheme, starts the sampler (which keeps the machine awake) and
// the bench, and ends both when the run ends, when the workstation stops giving a sign of
// life, or when it asks to. A sampler that ends before the bench ends the run too. Then it
// restores the scheme, deletes the browser's profile and its own task, and writes done.json.

import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, statSync, existsSync, appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { adapterCheck, stepper } from './shared.mjs'
import {
  ROOT,
  TMP,
  acPower,
  activeScheme,
  endRunBrowsers,
  gpuTargetTemp,
  killTree,
  remove,
  removeTask,
  restoreScheme,
  setBalanced,
  writeAtomic,
} from './win.mjs'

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

const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }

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

const done = {
  startedAtMs: Date.now(),
  exit: 1,
  signal: null,
  reason: null,
  adapter: null,
  power: null,
  gpuTargetTempC: null,
  end: null,
}
alive()
const beat = setInterval(alive, 1000)
let log = null,
  sampler = null,
  bench = null
try {
  mkdirSync(TMP, { recursive: true })
  log = openSync(consoleFile, 'a')
  done.power = setBalanced()
  say(`power scheme ${done.power.set} (was ${done.power.former})`)
  if (job.gpu === 'nvidia') done.gpuTargetTempC = gpuTargetTemp()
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
  let samplerEnd = null
  sampler.ended.then((end) => (samplerEnd = end))
  const samplerEnded = () => `the sampler ended before the run (${samplerEnd.error ?? `exit ${samplerEnd.exit}`})`
  // Its first line waits for nvidia-smi.
  const sampled = () => existsSync(samples) && statSync(samples).size > 0
  for (let i = 0; i < 300 && !sampled() && !samplerEnd; i++) await sleep(100)
  if (!sampled()) throw new Error(samplerEnd ? samplerEnded() : 'the sampler wrote nothing')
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
      if (samplerEnd) done.reason ??= samplerEnded()
      break
    }
    if (existsSync(file('cancel'))) done.reason = 'cancelled from the workstation'
    else if (age(file('heartbeat')) > job.heartbeatSeconds * 1000)
      done.reason = `no sign of the workstation for ${job.heartbeatSeconds} s`
    else if (Date.now() > deadline) done.reason = `longer than ${job.maxMinutes} minutes`
    else if (samplerEnd) done.reason = samplerEnded()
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
  // As the run leaves it, before the scheme goes back: a time counts only on the power it began on.
  const look = stepper(say)
  done.end = {
    powerScheme: await look('reading the power scheme', activeScheme),
    acPower: await look('reading the mains power', acPower),
  }
  // A failure of one step must not leave the rest undone. The scheme is the owner's: first.
  const step = stepper((text) => {
    say(text)
    done.reason ??= text
  })
  await step('restoring the power scheme', () => {
    done.restored = restoreScheme()
    say(`power scheme restored: ${done.restored?.active ?? 'nothing was noted'}`)
  })
  done.leftBrowsers = await step('closing the browser', () => endRunBrowsers(dir))
  await step('removing the profile', () => remove(file('profile')))
  await step('removing the temporary files', () => remove(TMP))
  if (done.reason) done.exit ||= 1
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
