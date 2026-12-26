// The course of the repeated runs of the ODX reference (odx.mjs), and their medians. What it
// touches (clock, sensors, GPU lock, the run itself) comes from outside, and what is done
// already is read from the records.

import { MAX_ATTEMPTS } from '../campaign/campaign.mjs'
import { nightWindow, waitForQuiet } from '../campaign/quiet.mjs'
import { ok } from '../campaign/records.mjs'

/** When a timed run may start and must have ended, in local time: a campaign's default. */
export const NIGHT = { start: '22:00', end: '07:00' }

const longestRun = (records, runMs) => {
  const took = records.filter(ok).map((r) => Date.parse(r.finishedAt) - Date.parse(r.startedAt))
  return took.length ? Math.max(...took) : runMs
}

/**
 * Run until `repeat` runs have ended well. A timed run waits for the night and an idle, cool
 * machine, with the GPU clock locked. A run that noise spoiled is repeated, as in a campaign.
 * @param {object} o
 * @param {number} o.repeat
 * @param {boolean} o.timed
 * @param {object[]} o.records those of earlier commands
 * @param {number} [o.runMs] how long a run takes, before one has ended well
 * @param {number} o.gpuClockMHz
 * @param {{ now: () => number, sleep: (ms: number) => Promise<void> }} o.clock
 * @param {{ read: () => Promise<object> }} o.sensors
 * @param {{ lock: (mhz: number) => void, release: () => void }} o.lock
 * @param {(conditions: { reading: object, nightEndMs: number | null }) => Promise<object>} o.execute
 *   one run → its record
 * @param {() => boolean} [o.aborted] a signal asked to stop
 * @returns {Promise<{ state: 'done' | 'not run' | 'failed' | 'interrupted', reason: string | null }>}
 */
export async function repeatRuns({
  repeat,
  timed,
  records,
  runMs = 0,
  gpuClockMHz,
  clock,
  sensors,
  lock,
  execute,
  log,
  aborted = () => false,
}) {
  const all = [...records]
  const done = () => all.filter(ok).length
  const night = timed ? nightWindow(clock.now(), NIGHT) : null
  const interrupted = { state: 'interrupted', reason: null }
  let rejected = 0
  try {
    while (done() < repeat) {
      const reading = timed
        ? await waitForQuiet({ clock, sensors, night, runMs: longestRun(all, runMs), log })
        : await sensors.read()
      if (aborted()) return interrupted
      if (!reading)
        return {
          state: 'not run',
          reason: `the morning limit: ${done()} of ${repeat} runs done; start the same command again to go on`,
        }
      if (timed) lock.lock(gpuClockMHz)
      log(`run ${done() + 1} of ${repeat}`)
      const record = await execute({ reading, nightEndMs: night?.endMs ?? null })
      all.push(record)
      const { state, reason } = record.result
      log(`${state}${reason ? `: ${reason}` : ''}`)
      if (aborted()) return interrupted
      if (state === 'ok') rejected = 0
      else if (state !== 'rejected-noise' || ++rejected >= MAX_ATTEMPTS)
        return { state: 'failed', reason: `${state}: ${reason}` }
    }
    return { state: 'done', reason: null }
  } catch (e) {
    if (aborted()) return interrupted
    throw e
  } finally {
    lock.release()
  }
}

const METRICS = [
  'wallSeconds',
  'reportedSeconds',
  'cpuSeconds',
  'gpuBusySeconds',
  'peakPssBytes',
  'peakVramBytes',
  'peakDiskBytes',
  'bytesWritten',
]

// Null when a run does not have the value: a median of the others would hide that.
function spreadOf(values) {
  if (!values.length || values.some((v) => v == null)) return null
  const sorted = [...values].sort((a, b) => a - b)
  const half = sorted.length >> 1
  const median = sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
  return { median, min: sorted[0], max: sorted.at(-1) }
}

/** The medians of the runs that ended well, with the lowest and the highest value beside each. */
export function summaryOf(records) {
  const runs = records.filter(ok)
  const metricsOf = (of) => Object.fromEntries(METRICS.map((m) => [m, spreadOf(runs.map((r) => of(r)?.[m]))]))
  const names = [...new Set(runs.flatMap((r) => Object.keys(r.stages)))]
  return {
    runs: runs.length,
    comparable: runs.length ? runs.every((r) => r.comparable) : null,
    notComparable: [...new Set(runs.map((r) => r.notComparable).filter(Boolean))],
    counts: Object.fromEntries(
      Object.keys(runs[0]?.counts ?? {}).map((key) => [key, spreadOf(runs.map((r) => r.counts[key]))]),
    ),
    stages: Object.fromEntries(names.map((name) => [name, metricsOf((r) => r.stages[name])])),
    total: metricsOf((r) => r.total),
  }
}
