// What the workstation asks of the laptop over SSH (session 0):
//   node ctl.mjs <command> [argument]
// The answer of a command is one line `@@ <json>`. `watch` streams the run's console, and
// takes each line on its standard input as the workstation's sign of life; `hold` keeps the
// laptop's lock for a run in the same way, for as long as its standard input is open.

import { execFileSync, execSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { TOUCH_MS, lockState, takeLock } from './lock.mjs'
import { TASK_PREFIX, psQuote, stepper } from './shared.mjs'
import {
  AGENT,
  LOCK,
  OWN_CHROME,
  OWN_NODE,
  ROOT,
  RUNS,
  TMP,
  acPower,
  activeScheme,
  age,
  beat,
  benchProcesses,
  endRunBrowsers,
  endRunPrograms,
  powershell,
  programsOf,
  readJson,
  readMarker,
  remove,
  removeOldAgents,
  removeTask,
  restoreScheme,
  runBrowsers,
  stamp,
  startDesktopTask,
  tasks,
  writeAtomic,
} from './win.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// How long an agent may be silent before it counts as gone.
const AGENT_SILENT_MS = 20_000

const runDir = (id) => {
  if (!/^[\w-]+$/.test(id ?? '')) throw new Error(`"${id}" is not a run`)
  return join(RUNS, id)
}
const runIds = () => (existsSync(RUNS) ? readdirSync(RUNS) : [])
const goingOn = (id) =>
  !existsSync(join(runDir(id), 'done.json')) && age(join(runDir(id), 'agent.alive')) < AGENT_SILENT_MS

const python = () => powershell('(Get-Command python).Source').trim()

function folderBytes(dir) {
  if (!existsSync(dir)) return 0
  let bytes = 0
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) bytes += statSync(join(e.parentPath, e.name), { throwIfNoEntry: false })?.size ?? 0
  return bytes
}

function noOtherRun(id) {
  const running = runIds().filter((other) => other !== id && goingOn(other))
  if (running.length) throw new Error(`a run is going on (${running.join(', ')}): wait for its end`)
}

// The owner's work goes before any run. A program that does not run says nothing of that work.
function noOwnersWork(name) {
  const working = programsOf(name)
  if (working === null) throw new Error(`${name} does not run: whether the owner has work there is not known`)
  if (working) throw new Error(`${name} has work of the owner's: start again when it has ended`)
}

/** Whether the workstation holds the lock for run `id` (`hold`). */
function heldFor(id) {
  const held = lockState(LOCK)
  return id !== undefined && held?.id === id && !held.stale
}

/** Do `work` with the lock: the one held for run `id`, or one of its own until `work` is over. */
async function withLock(id, work) {
  if (heldFor(id)) return work()
  const lock = takeLock(LOCK, id ?? 'a repair')
  const touching = setInterval(lock.touch, TOUCH_MS)
  try {
    return await work()
  } finally {
    clearInterval(touching)
    lock.release()
  }
}

/**
 * Undo what a run that did not end left: the power scheme first, which is the owner's, then its
 * task, programs, browsers, profile and temporary files, and old agents. A step that fails is in
 * `errors`. The run `ending` is ended even when it still gives signs of life.
 */
async function undo(ending) {
  noOtherRun(ending)
  const errors = []
  const step = stepper((text) => errors.push(text))
  const restored = await step('restoring the power scheme', restoreScheme)
  const removedTasks = []
  for (const { name } of (await step('listing the tasks', tasks)) ?? [])
    await step(`removing the task ${name}`, () => {
      removeTask(name)
      removedTasks.push(name)
    })
  const programs = (await step('ending the programs', () => endRunPrograms())) ?? 0
  const browsers = (await step('closing the browser', () => endRunBrowsers())) ?? 0
  for (const id of runIds())
    await step(`removing the profile of ${id}`, async () => remove(join(runDir(id), 'profile')))
  // Its last sign of life would still count as a run that goes on.
  if (ending) await step('forgetting the agent', () => remove(join(runDir(ending), 'agent.alive')))
  // A run that is still to be collected keeps the agent it was made with.
  const kept = () => runIds().map((id) => readJson(join(runDir(id), 'about.json'))?.agent)
  await step('removing old agents', () => removeOldAgents(kept()))
  await step('removing the temporary files', () => remove(TMP))
  return { removedTasks, killed: programs + browsers, restored, errors }
}

const repair = (id) => withLock(id, () => undo())

const commands = {
  repair,

  /** Keep the lock for a run until this connection's standard input ends. */
  async hold(id) {
    runDir(id)
    const lock = takeLock(LOCK, id)
    process.stdout.write(`@@ ${JSON.stringify({ held: id })}\n`)
    process.stdin.on('data', lock.touch)
    await new Promise((over) => process.stdin.on('end', over).on('error', over))
    lock.release()
    return { released: id }
  },

  state() {
    const cpu = os.cpus()
    return {
      powerScheme: activeScheme(),
      pendingRestore: readMarker(),
      lock: lockState(LOCK),
      tasks: tasks(),
      browsers: runBrowsers().length,
      processes: benchProcesses(),
      runs: runIds(),
      diskBytes: folderBytes(ROOT),
      freeRamBytes: os.freemem(),
      ramBytes: os.totalmem(),
      threads: cpu.length,
      cpu: cpu[0]?.model.trim(),
      system: os.release(),
      // Read from the file: no program of the owner is started for it.
      chrome: powershell(
        `(Get-Item ${
          existsSync(OWN_CHROME)
            ? psQuote(OWN_CHROME)
            : `(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe').'(default)'`
        }).VersionInfo.ProductVersion`,
      ).trim(),
      drivers: JSON.parse(
        powershell(
          'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{ name = $_.Name; driver = $_.DriverVersion } })',
        ),
      ),
      acPower: acPower(),
    }
  },

  /** `npm ci` in the bench tree, only when its lock file is not the installed one. */
  install() {
    const tree = join(ROOT, 'tree')
    const lock = createHash('sha256')
      .update(readFileSync(join(tree, 'package-lock.json')))
      .digest('hex')
    const stamp = join(tree, 'node_modules', '.bench-lock')
    if (existsSync(stamp) && readFileSync(stamp, 'utf8') === lock) return { installed: false }
    const cache = join(ROOT, 'npm-cache')
    // Empty files of the bench's own, so that no setting outside the folder applies. npm
    // refuses one file for both.
    const [user, global] = ['npmrc', 'npmrc-global'].map((name) => join(ROOT, name))
    writeAtomic(user, '')
    writeAtomic(global, '')
    // No install scripts: the run needs none, and they could write outside the bench folder.
    execSync(
      `npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --cache ${cache} --userconfig ${user} --globalconfig ${global}`,
      {
        cwd: tree,
        stdio: ['ignore', 2, 2],
        windowsHide: true,
        // The npm of the bench's own Node, on a computer that has none.
        env: existsSync(OWN_NODE) ? { ...process.env, PATH: `${dirname(OWN_NODE)};${process.env.PATH}` } : process.env,
      },
    )
    rmSync(cache, { recursive: true, force: true })
    writeAtomic(stamp, lock)
    return { installed: true }
  },

  /** Throws while the owner's program `name` has work. */
  free(name) {
    noOwnersWork(name)
    return { free: true }
  },

  async start(id) {
    const dir = runDir(id)
    noOtherRun(id)
    if (!heldFor(id)) throw new Error('the lock is not held for this run: another one may have begun')
    const jobFile = join(dir, 'job.json')
    const job = readJson(jobFile)
    if (job.busyWith) noOwnersWork(job.busyWith)
    stamp(join(dir, 'heartbeat'))
    writeAtomic(jobFile, JSON.stringify({ ...job, python: python(), task: `${TASK_PREFIX}${id}` }))
    startDesktopTask(`${TASK_PREFIX}${id}`, process.execPath, [join(AGENT, 'agent.mjs'), jobFile], {
      maxMinutes: job.maxMinutes,
      lowest: !!job.busyWith,
    })
    for (let i = 0; i < 60; i++) {
      if (existsSync(join(dir, 'agent.alive'))) return { started: true }
      await sleep(500)
    }
    removeTask(`${TASK_PREFIX}${id}`)
    throw new Error('the task did not start: is a user signed in at the desktop?')
  },

  async watch(id) {
    const dir = runDir(id)
    process.stdin.on('data', () => beat(join(dir, 'heartbeat')))
    // The connection is gone: the agent sees the missing heartbeat.
    process.stdin.on('end', () => process.exit(2))
    const log = join(dir, 'console.log')
    let offset = 0
    const stream = () => {
      if (!existsSync(log)) return
      const size = statSync(log).size
      if (size <= offset) return
      const buffer = Buffer.alloc(size - offset)
      const fd = openSync(log, 'r')
      const n = readSync(fd, buffer, 0, buffer.length, offset)
      closeSync(fd)
      offset += n
      process.stdout.write(buffer.subarray(0, n))
    }
    for (;;) {
      const over = existsSync(join(dir, 'done.json'))
      stream()
      if (over) break
      if (age(join(dir, 'agent.alive')) > AGENT_SILENT_MS) {
        console.log('== laptop: the agent is gone without a result')
        break
      }
      await sleep(500)
    }
    return { done: readJson(join(dir, 'done.json')) }
  },

  /**
   * Ask the agent to end the run; when it does not answer, end everything of the run here, the
   * power scheme first. What the run wrote at its end is given even when the repair fails.
   */
  async cancel(id) {
    const dir = runDir(id)
    const errors = []
    const step = stepper((text) => errors.push(text))
    if (existsSync(dir)) {
      await step('asking the run to end', () => stamp(join(dir, 'cancel')))
      const { answerSeconds = 60 } = readJson(join(dir, 'job.json')) ?? {}
      for (let i = 0; i < 2 * answerSeconds && goingOn(id); i++) await sleep(500)
      // The agent removes its own task just after done.json.
      if (existsSync(join(dir, 'done.json'))) await sleep(1000)
    }
    const repaired = await step('the repair', () => withLock(id, () => undo(id)))
    return {
      done: await step('reading done.json', () => readJson(join(dir, 'done.json'))),
      repair: { ...repaired, errors: [...errors, ...(repaired?.errors ?? [])] },
    }
  },

  async remove(id) {
    await remove(runDir(id))
    return { removed: id }
  },

  /** Delete the files of a copied folder that the workstation no longer has. */
  prune(relative) {
    const root = join(ROOT, relative)
    const names = JSON.parse(readFileSync(0, 'utf8'))
    if (!root.startsWith(`${ROOT}\\`) || names.some((n) => n.split('/').includes('..')))
      throw new Error(`not a folder of the bench: ${relative}`)
    for (const name of names) rmSync(join(root, name), { force: true })
    return { removed: names.length }
  },

  /**
   * Remove the whole bench folder, after a repair that left nothing; with the argument `force`
   * also when a run in it was not collected. The bench's own Node and Chrome stay: they were put
   * there by hand, and this runs on them. → `left`: what is still there beside them
   */
  clean(force) {
    // ROOT is where this file lies: never remove anything but the bench's own folder.
    if (!/[\\/]websfm-bench$/i.test(ROOT)) throw new Error(`not the bench folder: ${ROOT}`)
    return withLock(undefined, async () => {
      const finished = runIds().filter((id) => existsSync(join(runDir(id), 'done.json')))
      if (finished.length && force !== 'force')
        throw new Error(
          `runs that were not collected: ${finished.join(', ')} ("collect <id>" brings one back, "clean --force" deletes them)`,
        )
      const repaired = await undo()
      // The noted power scheme is in the folder: it stays until the scheme is back.
      const own = [OWN_NODE, OWN_CHROME].filter((file) => existsSync(file)).map((file) => basename(dirname(file)))
      const others = () => readdirSync(ROOT).filter((name) => !own.includes(name))
      if (!repaired.errors.length) {
        process.chdir(dirname(ROOT))
        const step = stepper((text) => repaired.errors.push(text))
        for (const folder of own.length ? others().map((name) => join(ROOT, name)) : [ROOT])
          await step('removing the folder', () =>
            statSync(folder).isDirectory()
              ? execFileSync('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', folder], { windowsHide: true })
              : rmSync(folder),
          )
      }
      const left = existsSync(ROOT) ? others() : []
      return { ...repaired, kept: own, left: left.length || (!own.length && existsSync(ROOT)) ? left : null }
    })
  },
}

const [command, argument] = process.argv.slice(2)
try {
  if (!commands[command]) throw new Error(`no such command: ${command}`)
  const answer = await commands[command](argument)
  process.stdout.write(`\n@@ ${JSON.stringify(answer)}\n`, () => process.exit(0))
} catch (e) {
  process.stdout.write(`\n@@ ${JSON.stringify({ error: e.message })}\n`, () => process.exit(1))
}
