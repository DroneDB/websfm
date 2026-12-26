// What the laptop's side asks of Windows: the power scheme and its marker file, the
// scheduled tasks and the processes of the bench. Nothing here reads localized text.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  BALANCED,
  TASK_PREFIX,
  encodePowerShell,
  isRunBrowser,
  markerBefore,
  parseSchemeGuid,
  psQuote,
  restoreAction,
} from './shared.mjs'

export const ROOT = join(dirname(import.meta.filename), '..')
export const RUNS = join(ROOT, 'runs')
const MARKER = join(ROOT, 'state', 'power.json')

const run = (exe, args) =>
  execFileSync(exe, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

export function powershell(script) {
  const all = `$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; ${script}`
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(all)])
}

/** The objects a PowerShell expression gives, as an array. */
const objects = (expression) =>
  JSON.parse(powershell(`ConvertTo-Json -Compress -InputObject @(${expression})`).trim() || '[]')

/** Write a file so that a reader, or a crash, sees the old content or the whole new one. */
export function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.new`, text)
  renameSync(`${file}.new`, file)
}

export const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null)

export const activeScheme = () => parseSchemeGuid(run('powercfg.exe', ['/getactivescheme']))

export const readMarker = () => readJson(MARKER)

/** Balanced, with the owner's scheme noted on disk first. → the marker */
export function setBalanced() {
  const marker = markerBefore(readMarker(), activeScheme())
  if (!marker.former) throw new Error('the active power scheme cannot be read')
  writeAtomic(MARKER, JSON.stringify(marker))
  run('powercfg.exe', ['/setactive', BALANCED])
  return marker
}

/** Put the noted scheme back. → { former, active } or null when nothing was noted. */
export function restoreScheme() {
  const marker = readMarker()
  const action = restoreAction(marker, marker && activeScheme())
  if (!action) return null
  if (action.setTo) run('powercfg.exe', ['/setactive', action.setTo])
  const active = activeScheme()
  if (action.setTo && active !== action.setTo) throw new Error(`the power scheme ${action.setTo} did not come back`)
  rmSync(MARKER)
  return { former: marker.former, active }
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
 * calls this. Normal priority: a task's own default is below normal.
 */
export function startDesktopTask(name, exe, argv, maxMinutes) {
  // conhost --headless: a console program in the desktop session without a window.
  const argument = ['--headless', exe, ...argv].map((a) => (a.startsWith('--') ? a : `"${a}"`)).join(' ')
  powershell(
    [
      `$a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument ${psQuote(argument)} -WorkingDirectory ${psQuote(ROOT)}`,
      `$u = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name`,
      `$p = New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Limited`,
      `$s = New-ScheduledTaskSettingsSet -Priority 4 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries ` +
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
      `ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; commandLine = $_.CommandLine } }`,
  )

/** The browser processes of the runs' profiles; no other browser is among them. */
export const runBrowsers = (under = RUNS) => processes(['chrome.exe']).filter((p) => isRunBrowser(p.commandLine, under))

export function killTree(pid) {
  try {
    run('taskkill.exe', ['/T', '/F', '/PID', String(pid)])
  } catch {
    /* it has ended */
  }
}

/** Kill the browsers of the runs' profiles. → how many there were */
export function killRunBrowsers(under = RUNS) {
  const found = runBrowsers(under)
  for (const p of found) killTree(p.pid)
  return found.length
}

/** The bench's other processes: those whose command line names the bench folder. */
export const benchProcesses = () =>
  processes(['node.exe', 'python.exe', 'conhost.exe'])
    .filter((p) => p.pid !== process.pid && p.commandLine?.toLowerCase().includes(ROOT.toLowerCase()))
    .map(({ pid, name }) => ({ pid, name }))
