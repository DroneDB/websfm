// The rules both ends use, without effects: the power scheme and its marker, which browser
// processes are a run's own, the adapter a run got, and PowerShell's command encoding.
// Plain Node; the whole folder is copied to the laptop, so it imports nothing outside it.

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

const plain = (path) => String(path).replaceAll('/', '\\').toLowerCase()

/** Whether a browser's command line names a profile under `runs`: then it is a run's own. */
export const isRunBrowser = (commandLine, runs) => plain(commandLine ?? '').includes(`${plain(runs)}\\`)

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
