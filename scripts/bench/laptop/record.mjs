// The run record of a run on the laptop: the campaign's record (../campaign/records.mjs),
// from the files the run left, with what Windows gives beside it.

import { adapterCheck } from './agent/shared.mjs'
import { machineReadings, outcomeOf, SCHEMA, stagesOf } from '../campaign/records.mjs'

/** The largest value of `key` among the samples taken while the app worked on a stage. */
function peakIn(samples, spans, key) {
  let peak = null
  for (const s of samples) {
    if (s[key] == null || !(spans ?? []).some((p) => s.t >= p.startEpochMs && s.t <= p.endEpochMs)) continue
    peak = Math.max(peak ?? 0, s[key])
  }
  return peak
}

/** `stagesOf`, with the working set and the shared GPU memory of each stage and of the chain. */
function stagesWithWindows(result, samples) {
  const made = stagesOf(result, samples)
  const all = []
  for (const [key, stage] of Object.entries(made.stages)) {
    const spans = result.stages[key].engineSpans
    all.push(...(spans ?? []))
    stage.peakWorkingSetBytes = peakIn(samples, spans, 'workingSetBytes')
    stage.peakVramSharedBytes = peakIn(samples, spans, 'vramSharedBytes')
  }
  made.total.peakWorkingSetBytes = peakIn(samples, all, 'workingSetBytes')
  made.total.peakVramSharedBytes = peakIn(samples, all, 'vramSharedBytes')
  return made
}

// NVML's clock event reasons: the power cap, and the slowdown for heat by software and hardware.
const POWER_CAP = 0x04
const SOFTWARE_THERMAL = 0x20
const HARDWARE_THERMAL = 0x40

/**
 * Whether the GPU slowed down for heat; null when that cannot be said. A laptop's driver sets
 * the software thermal reason together with the power cap in a cool GPU too: that pair is heat
 * only at the temperature the GPU is held at, `targetC`, or when one of the two is unknown.
 */
export function throttledForHeat(samples, targetC) {
  const hot = ({ throttle, gpuTempC }) =>
    (throttle & HARDWARE_THERMAL) !== 0 ||
    ((throttle & SOFTWARE_THERMAL) !== 0 &&
      ((throttle & POWER_CAP) === 0 || targetC == null || gpuTempC == null || gpuTempC >= targetC))
  if (samples.some(hot)) return true
  return samples.length && samples.every((s) => s.throttle != null) ? false : null
}

/** The clock event reasons as the driver gave them: each value with its samples and their highest temperature. */
function clockReasons(samples) {
  const seen = new Map()
  for (const { throttle: bits, gpuTempC } of samples) {
    if (bits == null) continue
    const before = seen.get(bits) ?? { bits, samples: 0, maxTempC: null }
    const maxTempC = gpuTempC == null ? before.maxTempC : Math.max(before.maxTempC ?? gpuTempC, gpuTempC)
    seen.set(bits, { bits, samples: before.samples + 1, maxTempC })
  }
  return seen.size ? [...seen.values()].sort((a, b) => a.bits - b.bits) : null
}

/**
 * When the owner's program that a run must not disturb had programs of its own at work (a CI job):
 * { samples: in how many, most: at once, firstAtMs }, null when nobody looked.
 */
function ownerPrograms(samples) {
  const seen = samples.filter((s) => s.ownerPrograms != null)
  if (!seen.length) return null
  const busy = seen.filter((s) => s.ownerPrograms > 0)
  const most = Math.max(0, ...busy.map((s) => s.ownerPrograms))
  return { samples: busy.length, most, firstAtMs: busy[0]?.t ?? null }
}

/** Whether the power scheme or the mains power is another one at the end; null when that was not read. */
function powerChanged(done, state) {
  const pairs = [
    [done.power?.set, done.end?.powerScheme],
    [state.acPower, done.end?.acPower],
  ]
  if (pairs.some(([start, end]) => start != null && end != null && start !== end)) return true
  return pairs.some((pair) => pair.includes(null) || pair.includes(undefined)) ? null : false
}

const DRIVER_NAME = { nvidia: /nvidia/i, amd: /amd|radeon/i, intel: /intel/i }

// A program's own words can name a file of the user who is signed in there.
const withoutUser = (text) => text?.replace(/([a-z]:[\\/]+users[\\/]+)[^\\/\s"']+/gi, '$1<user>') ?? null

/**
 * @param {object} o
 * @param {object} o.done what the agent wrote at the end of the run
 * @param {object | null} o.result the bench's <out>.json
 * @param {object[]} o.samples the sampler's lines
 * @param {object} o.state the laptop's state before the run
 * @param {string} [o.computer] the kind of computer, never its name
 * @param {string} o.agent the hash that names the agent's code on the laptop
 */
export function laptopRecord({
  done,
  result,
  samples,
  config,
  build,
  dataset,
  state,
  computer = 'laptop',
  gpu,
  mode,
  driver,
  agent,
  logTail,
}) {
  const ended = done.reason ? { ...result, error: done.reason } : result
  const outcome = outcomeOf({ exit: done.exit, signal: done.signal, result: ended, logTail })
  return {
    schema: SCHEMA,
    campaign: null,
    proof: null,
    mode,
    startedAt: new Date(done.startedAtMs).toISOString(),
    finishedAt: new Date(done.finishedAtMs).toISOString(),
    driver,
    agent,
    followApp: String(config.followApp) === 'true',
    build,
    config,
    dataset,
    input: null,
    environment: {
      computer,
      gpu,
      cpu: state.cpu,
      threads: state.threads,
      ramBytes: state.ramBytes,
      freeRamBytesBefore: state.freeRamBytes,
      system: state.system,
      browser: result?.browserVersion ?? null,
      headless: !config.headed,
      driver: state.drivers.find((d) => DRIVER_NAME[gpu].test(d.name))?.driver ?? null,
      adapter: result?.adapter ?? null,
      photoSource: result?.photoSource ?? null,
      powerMode: done.power?.set ?? null,
      formerPowerMode: done.power?.former ?? null,
      powerModeAtEnd: done.end?.powerScheme ?? null,
      acPower: state.acPower,
      acPowerAtEnd: done.end?.acPower ?? null,
      powerChanged: powerChanged(done, state),
      memoryBudgetGb: config.memBudgetGb ?? null,
      ownerPrograms: ownerPrograms(samples),
      ...machineReadings(samples),
      gpuThrottled: throttledForHeat(samples, done.gpuTargetTempC),
      gpuTargetTempC: done.gpuTargetTempC ?? null,
      gpuClockReasons: clockReasons(samples),
    },
    ...(result ? stagesWithWindows(result, samples) : { stages: {}, total: null, gaps: null }),
    quality: result?.quality ?? null,
    result: { ...outcome, reason: withoutUser(outcome.reason) },
  }
}

/** What stands for done.json when the agent was ended before it could write one. */
export function lostRun({ startedAtMs, gpu }, samples, console, reason) {
  const finishedAtMs = Math.max(startedAtMs, samples.at(-1)?.t ?? 0)
  return { startedAtMs, finishedAtMs, exit: 1, signal: null, reason, adapter: adapterCheck(console, gpu) }
}

/**
 * The exit code of a run that gave a result: that of run-bench.mjs, and 1 where that is 0 but
 * the run is not good, was interrupted, or was not cleaned up after (`errors`).
 */
export const runExit = ({ done, errors, interrupted }) =>
  interrupted ? 1 : done.exit || (done.reason || !done.adapter?.ok || errors.length ? 1 : 0)
