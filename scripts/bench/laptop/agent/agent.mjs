// One run on the laptop, started by the scheduled task in the desktop session:
//   node agent.mjs <run folder>/job.json
// It notes and sets the power scheme, starts the sampler (which keeps the machine awake) and
// the bench, and ends both when the run ends, when the workstation stops giving a sign of
// life, or when it asks to. A sampler that ends before the bench ends the run too, and so does
// the work of the owner's program that the job names, or not knowing of it. Then it restores the scheme, deletes the browser's profile and its own task, and writes done.json.

import { spawn } from 'node:child_process'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  existsSync,
  appendFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { adapterCheck, ownerNeeds, stepper } from './shared.mjs'
import {
  AGENT,
  OWN_CHROME,
  ROOT,
  TMP,
  acPower,
  age,
  beat,
  endRunBrowsers,
  gpuTargetTemp,
  killTree,
  remove,
  removeTask,
  restoreScheme,
  setBalanced,
  stamp,
  tailOf,
  writeAtomic,
} from './win.mjs'

const jobFile = process.argv[2]
const job = JSON.parse(readFileSync(jobFile, 'utf8'))
const dir = dirname(jobFile)
const file = (name) => join(dir, name)
// A wait that does not keep the process alive once nothing else does.
const sleep = (ms) => setTimeout(ms, null, { ref: false })

const consoleFile = file('console.log')
/** A line in the run's console; one that cannot be written must not end the run. */
function say(text) {
  try {
    appendFileSync(consoleFile, `== laptop: ${text}\n`)
  } catch {
    /* in use */
  }
}

const env = {
  ...process.env,
  PYTHONDONTWRITEBYTECODE: '1',
  ...(existsSync(OWN_CHROME) && { WEBSFM_BENCH_CHROME: OWN_CHROME }),
}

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
  restored: null,
}

function writeDone() {
  if (done.reason) done.exit ||= 1
  done.finishedAtMs = Date.now()
  try {
    writeAtomic(file('done.json'), JSON.stringify(done))
  } catch (e) {
    say(`done.json was not renamed into place: ${e.message}`)
    try {
      writeFileSync(file('done.json'), JSON.stringify(done))
    } catch (e2) {
      say(`done.json was not written: ${e2.message}`)
    }
  }
}

function removeOwnTask() {
  try {
    // Without stopping it: that would end this process.
    removeTask(job.task, { stop: false })
  } catch (e) {
    say(`the task ${job.task} was not removed: ${e.message}`)
  }
}

// An error that no step caught would end this process here, with the owner's scheme still
// changed. It gives the scheme back at once, and the run ends as any other; when the run does
// not get there, this does it.
function onUncaught(e) {
  done.reason ??= `an error in the agent: ${e?.message ?? e}`
  say(done.reason)
  try {
    done.restored = restoreScheme() ?? done.restored
  } catch (e2) {
    say(`restoring the power scheme failed: ${e2.message}`)
  }
  const giveUp = () => {
    writeDone()
    removeOwnTask()
    process.exit(1)
  }
  globalThis.setTimeout(giveUp, 120_000).unref()
}
process.on('uncaughtException', onUncaught)
process.on('unhandledRejection', onUncaught)

const alive = () => beat(file('agent.alive'))
alive()
const beating = setInterval(alive, 1000)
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
      join(AGENT, 'sampler.py'),
      ...['--profile', file('profile'), '--out', samples, '--stop-file', file('sampler.stop')],
      ...['--keep-awake', '--gpu', job.gpu],
      ...(job.mode === 'time' ? ['--sensors-only'] : []),
      ...(job.busyWith ? ['--owner', job.busyWith] : []),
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
  const ownerWaits = () =>
    job.busyWith && ownerNeeds(job.busyWith, tailOf(samples), { since: done.startedAtMs, now: Date.now() })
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
      Object.assign(done, { exit: end.exit ?? 1, signal: end.signal, reason: done.reason ?? end.error ?? null })
      if (samplerEnd) done.reason ??= samplerEnded()
      break
    }
    if (done.reason) break
    if (existsSync(file('cancel'))) done.reason = 'cancelled from the workstation'
    else if (age(file('heartbeat')) > job.heartbeatSeconds * 1000)
      done.reason = `no sign of the workstation for ${job.heartbeatSeconds} s`
    else if (Date.now() > deadline) done.reason = `longer than ${job.maxMinutes} minutes`
    else if (samplerEnd) done.reason = samplerEnded()
    else if (ownerWaits()) done.reason = ownerWaits()
    else if (done.adapter && !done.adapter.ok) {
      done.reason = `asked for the ${job.gpu} GPU, got: ${done.adapter.text}`
      done.exit = 3
    } else continue
    break
  }
  if (done.adapter && !done.adapter.ok) done.exit = 3
} catch (e) {
  done.reason ??= e.message
} finally {
  // A failure of one step must not leave the rest undone.
  const step = stepper((text) => {
    say(text)
    done.reason ??= text
  })
  // The scheme is the owner's: before anything that waits or can fail.
  await step('restoring the power scheme', () => {
    done.restored = restoreScheme() ?? done.restored
  })
  say(`power scheme restored: ${done.restored?.active ?? 'nothing was noted'}`)
  if (done.reason) say(done.reason)
  if (bench && bench.child.exitCode === null && bench.child.signalCode === null)
    await step('ending the bench', async () => {
      killTree(bench.child.pid)
      await within(bench.ended, 10_000)
    })
  if (sampler) {
    await step('stopping the sampler', () => stamp(file('sampler.stop')))
    await step('ending the sampler', async () => {
      if (!(await within(sampler.ended, 10_000))) killTree(sampler.child.pid)
    })
  }
  // A time counts only on the power the run began on.
  done.end = {
    powerScheme: done.restored?.found ?? null,
    acPower: await stepper(say)('reading the mains power', acPower),
  }
  done.leftBrowsers = await step('closing the browser', () => endRunBrowsers(dir))
  await step('removing the profile', () => remove(file('profile')))
  await step('removing the temporary files', () => remove(TMP))
  if (log !== null) await step('closing the console', () => closeSync(log))
  clearInterval(beating)
  writeDone()
  removeOwnTask()
}
