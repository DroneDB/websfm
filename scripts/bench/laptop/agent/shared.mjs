// The rules both ends use, without effects: the power scheme and its marker, which processes
// are a run's own, the adapter a run got, and PowerShell's command encoding.
// Plain Node; the whole folder is copied to the laptop, so it imports nothing outside it.

import { win32 } from 'node:path'

export const BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e'
export const TASK_PREFIX = 'websfm-bench-'

const GUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i

/** The scheme in what `powercfg /getactivescheme` prints, in any language; null without one. */
export const parseSchemeGuid = (text) => GUID.exec(text ?? '')?.[0].toLowerCase() ?? null

/**
 * The marker to write before the scheme is changed. One that is there already is kept: its
 * `former` is the owner's scheme, and the active one is by now the one a run set.
 */
export const markerBefore = (existing, active) => existing ?? { former: active, set: BALANCED }

/**
 * What a marker asks for now: { setTo } (null: leave the scheme), or null without a marker.
 * A scheme that is neither the former one nor the one a run set was chosen since by someone
 * else, and stays.
 */
export function restoreAction(marker, active) {
  if (!marker) return null
  return { setTo: active === marker.set || active === marker.former ? marker.former : null }
}

const plain = (path) => win32.normalize(String(path)).toLowerCase()

/** The value of a browser's --user-data-dir, the last one given as Chrome reads it; null without one. */
function profileOf(commandLine) {
  const words = (commandLine?.match(/(?:[^\s"]|"[^"]*"?)+/g) ?? []).map((w) => w.replaceAll('"', ''))
  // What follows one of these is an address to open, whatever it looks like.
  const end = words.findIndex((w) => w === '--' || w === '--single-argument')
  const key = '--user-data-dir='
  const word = words.slice(0, end < 0 ? words.length : end).findLast((w) => w.startsWith(key))
  return word === undefined ? null : word.slice(key.length)
}

/** Whether a browser's own profile is below the folder `runs`: then it is a run's. */
export const isRunBrowser = (commandLine, runs) => plain(profileOf(commandLine) ?? '').startsWith(`${plain(runs)}\\`)

/** Whether a command line names something below `folder`, not just one whose name starts alike. */
export const namesBelow = (commandLine, folder) =>
  (commandLine ?? '')
    .replaceAll('/', '\\')
    .toLowerCase()
    .includes(`${plain(folder)}\\`)

/** The processes of a list that no other one of it started. */
export const rootsOf = (list) => list.filter((p) => !list.some((q) => q.pid === p.parent && q.pid !== p.pid))

/** The temperature an NVIDIA GPU is held at, in what `nvidia-smi -q -d TEMPERATURE` prints; null without one. */
export function parseTargetTemp(text) {
  const value = /^\s*GPU Target Temperature[^:\n]*:\s*([\d.]+) C\s*$/m.exec(text ?? '')?.[1]
  return value === undefined ? null : Number(value)
}

/**
 * What runs steps so that each counts on its own: one that fails is told to `failed` and gives
 * null, and the next is still done.
 */
export const stepper = (failed) => async (what, work) => {
  try {
    return await work()
  } catch (e) {
    failed(`${what} failed: ${e.message}`)
    return null
  }
}

/** Without a word on the owner's program for so long, a run beside it ends. */
const OWNER_SILENT_MS = 10_000

/**
 * Why a run must end for the owner's program `name`, or null. `samples`: the end of the sampler's
 * file; the last line that knows how many programs it has at work (`ownerPrograms`) counts.
 * `since`: when the run began.
 */
export function ownerNeeds(name, samples, { since, now }) {
  const lines = samples.split('\n').slice(0, -1) // the last one is being written
  const known = lines.flatMap((line) => {
    try {
      const { t, ownerPrograms } = JSON.parse(line)
      return ownerPrograms == null ? [] : [{ t, ownerPrograms }]
    } catch {
      return [] // cut at the front
    }
  })
  const last = known.at(-1)
  if (last?.ownerPrograms) return `${name} has work of the owner's`
  if (now - (last?.t ?? since) > OWNER_SILENT_MS)
    return `for ${OWNER_SILENT_MS / 1000} s nothing tells whether ${name} has work of the owner's`
  return null
}

const ADAPTER_LINE = /^== gpu: (.*)$/m

/**
 * What the run's console says about its adapter: null while it says nothing, else
 * { text, ok }: ok only for a hardware adapter of the asked vendor.
 */
export function adapterCheck(console, gpu) {
  const text = ADAPTER_LINE.exec(console)?.[1].trim()
  if (text === undefined) return null
  return { text, ok: text.split(' ')[0].toLowerCase() === gpu && !text.includes('(software)') }
}

export const encodePowerShell = (script) => Buffer.from(script, 'utf16le').toString('base64')

/** A value as a PowerShell single-quoted string. */
export const psQuote = (value) => `'${String(value).replaceAll("'", "''")}'`
