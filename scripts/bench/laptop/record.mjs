// The run record of a run on the laptop: the campaign's record (../campaign/records.mjs),
// from the files the run left, with what Windows gives beside it.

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

const DRIVER_NAME = { nvidia: /nvidia/i, amd: /amd|radeon/i }

/**
 * @param {object} o
 * @param {object} o.done what the agent wrote at the end of the run
 * @param {object | null} o.result the bench's <out>.json
 * @param {object[]} o.samples the sampler's lines
 * @param {object} o.state the laptop's state before the run
 */
export function laptopRecord({ done, result, samples, config, build, dataset, state, gpu, mode, driver, logTail }) {
  const ended = done.reason ? { ...result, error: done.reason } : result
  return {
    schema: SCHEMA,
    campaign: null,
    proof: null,
    mode,
    startedAt: new Date(done.startedAtMs).toISOString(),
    finishedAt: new Date(done.finishedAtMs).toISOString(),
    driver,
    followApp: String(config.followApp) === 'true',
    build,
    config,
    dataset,
    input: null,
    environment: {
      computer: 'laptop',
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
      powerMode: done.power?.set ?? null,
      formerPowerMode: done.power?.former ?? null,
      acPower: state.acPower,
      memoryBudgetGb: config.memBudgetGb ?? null,
      ...machineReadings(samples),
    },
    ...(result ? stagesWithWindows(result, samples) : { stages: {}, total: null, gaps: null }),
    quality: result?.quality ?? null,
    result: outcomeOf({ exit: done.exit, signal: done.signal, result: ended, logTail }),
  }
}
