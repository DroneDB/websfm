// What the laptop's side asks of Windows: the power scheme and its marker file, the
// scheduled tasks and the processes of the bench. Nothing here reads localized text.

import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  BALANCED,
  TASK_PREFIX,
  encodePowerShell,
  isRunBrowser,
  markerBefore,
  namesBelow,
  parseSchemeGuid,
  parseTargetTemp,
  psQuote,
  restoreAction,
  rootsOf,
} from './shared.mjs'

// This folder is agent\<hash of its content>\: code that a run uses is never written over.
export const AGENT = dirname(import.meta.filename)
const AGENTS = dirname(AGENT)
export const ROOT = dirname(AGENTS)
export const RUNS = join(ROOT, 'runs')
export const TMP = join(ROOT, 'tmp')
export const LOCK = join(ROOT, 'state', 'run.lock')
// Where the bench's own Node and Chrome are, on a computer that has none.
export const OWN_NODE = join(ROOT, 'node', 'node.exe')
export const OWN_CHROME = join(ROOT, 'chrome', 'chrome.exe')
const MARKER = join(ROOT, 'state', 'power.json')

// Every program started from here inherits it: npm, PowerShell, the bench and its browser
// put their temporary files in the bench's own folder.
process.env.TEMP = process.env.TMP = TMP

// Each program has a time limit: one that hangs must not hold up what comes after it.
const run = (exe, args, timeout = 10_000) =>
  execFileSync(exe, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout })

export function powershell(script, timeout = 60_000) {
  mkdirSync(TMP, { recursive: true })
  const all = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; ${script}`
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(all)], timeout)
}

/** The objects a PowerShell expression gives, as an array. */
const objects = (expression) =>
  JSON.parse(powershell(`ConvertTo-Json -Compress -InputObject @(${expression})`).trim() || '[]')

// Another program (a reader, a virus scanner) has the file open: over in a moment.
const IN_USE = ['EPERM', 'EACCES', 'EBUSY']
const TRIES = 50
// Without giving way, so that it also works on the way out of a process.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Write a file so that a reader, or a crash, sees the old content or the whole new one. A file
 * that is in use is tried again for 5 s.
 */
export function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  for (let left = TRIES; ; left--) {
    try {
      writeFileSync(`${file}.new`, text)
      renameSync(`${file}.new`, file)
      return
    } catch (e) {
      if (!IN_USE.includes(e.code) || left <= 1) throw e
      pause(100)
    }
  }
}

/** Write the time in place: for a file whose presence or age is all that is read. */
export const stamp = (file) => writeFileSync(file, String(Date.now()))

/** A sign of life. One that cannot be written is left out: the next one follows. */
export function beat(file) {
  try {
    stamp(file)
  } catch {
    /* in use */
  }
}

/** How long ago a file was written, in ms; Infinity without one. */
export const age = (file) => Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity)

/** Delete a file or folder; one that a program still closes is tried again for a while. */
export const remove = (path) => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })

/** The last lines of a file that grows: at least 60 of the sampler's. */
export function tailOf(file) {
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, size - buffer.length))
  } finally {
    closeSync(fd)
  }
}

export const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)

export const activeScheme = () => parseSchemeGuid(run('powercfg.exe', ['/getactivescheme']))

/** Whether the laptop is on mains power. Its agent asks it while it gives no sign of life: 10 s at most. */
export const acPower = () =>
  powershell(
    'Add-Type -AssemblyName System.Windows.Forms; [string][System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus',
    10_000,
  ).trim() === 'Online'

/** The temperature the first NVIDIA GPU is held at (the one the sampler reads), or null. */
export function gpuTargetTemp() {
  try {
    return parseTargetTemp(run('nvidia-smi', ['-q', '-i', '0', '-d', 'TEMPERATURE']))
  } catch {
    return null // unknown, and the record says so
  }
}

export const readMarker = () => readJson(MARKER)

/** Balanced, with the owner's scheme noted on disk first. → the marker */
export function setBalanced() {
  const marker = markerBefore(readMarker(), activeScheme())
  if (!marker.former) throw new Error('the active power scheme cannot be read')
  writeAtomic(MARKER, JSON.stringify(marker))
  run('powercfg.exe', ['/setactive', BALANCED])
  return marker
}

/** Put the noted scheme back. → { former, found: the one before, active }, or null when nothing was noted. */
export function restoreScheme() {
  const marker = readMarker()
  if (!marker) return null
  const found = activeScheme()
  const action = restoreAction(marker, found)
  if (action.setTo) run('powercfg.exe', ['/setactive', action.setTo])
  const active = activeScheme()
  if (action.setTo && active !== action.setTo) throw new Error(`the power scheme ${action.setTo} did not come back`)
  rmSync(MARKER)
  return { former: marker.former, found, active }
}

export const tasks = () =>
  objects(
    `Get-ScheduledTask -TaskName ${psQuote(`${TASK_PREFIX}*`)} -ErrorAction SilentlyContinue | ` +
      `ForEach-Object { [pscustomobject]@{ name = $_.TaskName; state = [string]$_.State } }`,
  )

export function removeTask(name, { stop = true } = {}) {
  const task = `-TaskName ${psQuote(name)}`
  powershell(
    `if (Get-ScheduledTask ${task} -ErrorAction SilentlyContinue) { ` +
      `${stop ? `Stop-ScheduledTask ${task}; ` : ''}Unregister-ScheduledTask ${task} -Confirm:$false }`,
  )
}

/**
 * A task that runs `exe argv` once, now, in the desktop session of the signed-in user who
 * calls this. Normal priority: a task's own default is below normal. `lowest`: only what nobody
 * else wants of the processors and the disk.
 */
export function startDesktopTask(name, exe, argv, { maxMinutes, lowest = false }) {
  // conhost --headless: a console program in the desktop session without a window.
  const argument = ['--headless', exe, ...argv].map((a) => (a.startsWith('--') ? a : `"${a}"`)).join(' ')
  powershell(
    [
      `$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${psQuote(argument)} -WorkingDirectory ${psQuote(ROOT)}`,
      `$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name`,
      `$p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited`,
      `$s = New-ScheduledTaskSettingsSet -Priority ${lowest ? 10 : 4} -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ` +
        `-MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes ${Math.ceil(maxMinutes) + 5})`,
      `Register-ScheduledTask -TaskName ${psQuote(name)} -Action $a -Principal $p -Settings $s | Out-Null`,
      // The caller over SSH is elevated and the task is not: without this right the task
      // could not remove itself when no one is left to do it.
      `$t = New-Object -ComObject Schedule.Service; $t.Connect()`,
      `$i = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value`,
      `$t.GetFolder('\\').GetTask(${psQuote(name)}).SetSecurityDescriptor("D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;$i)", 0)`,
      `Start-ScheduledTask -TaskName ${psQuote(name)}`,
    ].join('; '),
  )
}

const processes = (names) =>
  objects(
    `Get-CimInstance Win32_Process -Filter ${psQuote(names.map((n) => `Name='${n}'`).join(' OR '))} | ` +
      `ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; commandLine = $_.CommandLine } }`,
  )

/** How many programs the program `name` has started that are at work now; null when it does not run. */
export function programsOf(name) {
  const parents = processes([name]).map((p) => p.pid)
  if (!parents.length) return null
  return Number(
    powershell(
      `@(Get-CimInstance Win32_Process -Filter ${psQuote(parents.map((p) => `ParentProcessId=${p}`).join(' OR '))}).Count`,
    ),
  )
}

/** The browser processes of the runs' profiles; no other browser is among them. */
export const runBrowsers = (under = RUNS) => processes(['chrome.exe']).filter((p) => isRunBrowser(p.commandLine, under))

export function killTree(pid) {
  try {
    run('taskkill.exe', ['/T', '/F', '/PID', String(pid)])
  } catch {
    /* it has ended */
  }
}

/**
 * End every process that `list` gives: one that none of the others started, with its tree, and
 * then the list anew, because Windows gives the number of an ended process to another one.
 * → how many trees were ended
 */
async function endAll(list) {
  const ended = new Set()
  for (let round = 0; round < 40; round++) {
    const left = list()
    if (!left.length) return ended.size
    const roots = rootsOf(left)
    // One that does not end must not keep the others from their turn.
    const next = (roots.find((p) => !ended.has(p.pid)) ?? roots[0] ?? left[0]).pid
    // It was told to end already and is still there: it gets a moment.
    if (ended.has(next)) await sleep(250)
    ended.add(next)
    killTree(next)
  }
  throw new Error(`${list().length} processes of a run do not end`)
}

/** End the browsers of the runs' profiles. */
export const endRunBrowsers = (under = RUNS) => endAll(() => runBrowsers(under))

const programs = () => processes(['node.exe', 'python.exe', 'conhost.exe']).filter((p) => p.pid !== process.pid)

/** End the agent, sampler and bench of the runs: the programs with a file below `under` on their command line. */
export const endRunPrograms = (under = RUNS) =>
  endAll(() => programs().filter((p) => p.name !== 'conhost.exe' && namesBelow(p.commandLine, under)))

/** The bench's processes beside the browser: those whose command line names a file of its folder. */
export const benchProcesses = () =>
  programs()
    .filter((p) => namesBelow(p.commandLine, ROOT))
    .map(({ pid, name }) => ({ pid, name }))

/**
 * Remove the agent folders beside this one, but for those of `kept` (their names) and those a
 * program runs from. Only for the holder of the lock.
 */
export async function removeOldAgents(kept) {
  const others = readdirSync(AGENTS).filter((name) => name !== basename(AGENT) && !kept.includes(name))
  if (!others.length) return
  const running = programs().map((p) => (p.commandLine ?? '').replaceAll('/', '\\').toLowerCase())
  for (const name of others) {
    const path = join(AGENTS, name)
    if (!running.some((line) => line.includes(path.replaceAll('/', '\\').toLowerCase()))) await remove(path)
  }
}
