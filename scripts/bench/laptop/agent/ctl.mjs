// What the workstation asks of the laptop over SSH (session 0):
//   node ctl.mjs <command> [argument]
// The answer of a command is one line `@@ <json>`. `watch` streams the run's console, and
// takes each line on its standard input as the workstation's sign of life.

import { execFileSync, execSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { TASK_PREFIX } from './shared.mjs'
import {
  ROOT,
  RUNS,
  activeScheme,
  benchProcesses,
  killRunBrowsers,
  killTree,
  powershell,
  readJson,
  readMarker,
  removeTask,
  restoreScheme,
  runBrowsers,
  startDesktopTask,
  tasks,
  writeAtomic,
} from './win.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const age = (path) => (existsSync(path) ? Date.now() - statSync(path).mtimeMs : Infinity)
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

/** Undo what a run that did not end left: its task, browsers, profile and power scheme. */
function repair() {
  const running = runIds().filter(goingOn)
  if (running.length) throw new Error(`a run is going on (${running.join(', ')}): cancel it first`)
  const removedTasks = tasks().map((t) => t.name)
  for (const name of removedTasks) removeTask(name)
  const killed = killRunBrowsers()
  for (const id of runIds()) rmSync(join(runDir(id), 'profile'), { recursive: true, force: true })
  const restored = restoreScheme()
  return { removedTasks, killed, restored }
}

const commands = {
  repair,

  state() {
    const cpu = os.cpus()
    return {
      powerScheme: activeScheme(),
      pendingRestore: readMarker(),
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
        `(Get-Item (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe').'(default)').VersionInfo.ProductVersion`,
      ).trim(),
      drivers: JSON.parse(
        powershell(
          'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{ name = $_.Name; driver = $_.DriverVersion } })',
        ),
      ),
      acPower:
        powershell(
          'Add-Type -AssemblyName System.Windows.Forms; [string][System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus',
        ).trim() === 'Online',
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
      { cwd: tree, stdio: ['ignore', 2, 2], windowsHide: true },
    )
    rmSync(cache, { recursive: true, force: true })
    writeAtomic(stamp, lock)
    return { installed: true }
  },

  async start(id) {
    const dir = runDir(id)
    const jobFile = join(dir, 'job.json')
    const job = readJson(jobFile)
    writeAtomic(join(dir, 'heartbeat'), '')
    writeAtomic(jobFile, JSON.stringify({ ...job, python: python(), task: `${TASK_PREFIX}${id}` }))
    startDesktopTask(
      `${TASK_PREFIX}${id}`,
      process.execPath,
      [join(ROOT, 'agent', 'agent.mjs'), jobFile],
      job.maxMinutes,
    )
    for (let i = 0; i < 60; i++) {
      if (existsSync(join(dir, 'agent.alive'))) return { started: true }
      await sleep(500)
    }
    removeTask(`${TASK_PREFIX}${id}`)
    throw new Error('the task did not start: is a user signed in at the desktop?')
  },

  async watch(id) {
    const dir = runDir(id)
    const beat = () => writeAtomic(join(dir, 'heartbeat'), String(Date.now()))
    process.stdin.on('data', beat)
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

  /** Ask the agent to end the run; when it does not answer, end everything of the run here. */
  async cancel(id) {
    const dir = runDir(id)
    if (!existsSync(dir)) return { done: null }
    writeAtomic(join(dir, 'cancel'), '')
    for (let i = 0; i < 120 && goingOn(id); i++) await sleep(500)
    // The agent removes its own task just after done.json.
    await sleep(1000)
    if (goingOn(id)) {
      removeTask(`${TASK_PREFIX}${id}`)
      for (const p of benchProcesses()) if (p.name === 'node.exe' || p.name === 'python.exe') killTree(p.pid)
    }
    return { done: readJson(join(dir, 'done.json')), repair: repair() }
  },

  remove(id) {
    rmSync(runDir(id), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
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

  /** Remove the whole bench folder, after a repair. */
  clean() {
    // ROOT is where this file lies: never remove anything but the bench's own folder.
    if (!/\\websfm-bench$/i.test(ROOT)) throw new Error(`not the bench folder: ${ROOT}`)
    const repaired = repair()
    process.chdir(os.tmpdir())
    execFileSync('cmd.exe', ['/d', '/c', 'rmdir', '/s', '/q', ROOT], { windowsHide: true })
    return { ...repaired, left: existsSync(ROOT) }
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
