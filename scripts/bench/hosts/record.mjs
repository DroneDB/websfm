// The record of a run on a Linux computer that belongs to others: the campaign's record
// (../campaign/records.mjs), with what kind of computer it was and what the run was allowed.

import { machineReadings, outcomeOf, SCHEMA } from '../campaign/records.mjs'
import { stagesWithShared } from '../laptop/record.mjs'

/** What stands for done.json when the agent was ended before it could write one. */
const lost = (samples) => ({
  startedAtMs: samples[0]?.t ?? 0,
  finishedAtMs: samples.at(-1)?.t ?? 0,
  exit: 1,
  reason: 'the agent ended without a result: its unit was ended, for its memory limit or from outside',
})

/**
 * @param {object} o
 * @param {string} o.computer the kind of computer, never its name
 * @param {object} o.job what the control sent: { mode, about: { gpu, driver, build, dataset, limits } }
 * @param {object | null} o.done what the agent wrote at the end
 * @param {object | null} o.result the bench's <out>.json
 * @param {object[]} o.samples the sampler's lines
 */
export function hostRecord({ computer, job, done: written, config, result, samples, logTail }) {
  const done = written ?? lost(samples)
  const { gpu, driver, build, dataset, limits } = job.about
  const { state = {}, exit, signal = null, reason } = done
  return {
    schema: SCHEMA,
    campaign: null,
    proof: null,
    mode: job.mode,
    startedAt: new Date(done.startedAtMs).toISOString(),
    finishedAt: new Date(done.finishedAtMs).toISOString(),
    driver,
    followApp: String(config?.followApp) === 'true',
    build,
    config,
    dataset,
    input: null,
    environment: {
      computer,
      gpu,
      ...state,
      limits,
      browser: result?.browserVersion ?? null,
      headless: true,
      adapter: result?.adapter ?? null,
      photoSource: result?.photoSource ?? null,
      memoryBudgetGb: config?.memBudgetGb ?? null,
      memoryBudgetScope: config?.memBudgetScope ?? null,
      ...machineReadings(samples),
      lowestFreeRamBytes: done.lowestFreeRamBytes ?? null,
      unitPeakBytes: done.unitPeakBytes ?? null,
      outOfMemoryKills: done.outOfMemoryKills ?? null,
      otherCpus: done.otherCpus ?? null,
    },
    ...(result ? stagesWithShared(result, samples) : { stages: {}, total: null, gaps: null }),
    quality: result?.quality ?? null,
    result: outcomeOf({
      exit,
      signal,
      result: reason ? { ...result, error: reason } : result,
      logTail: exit ? logTail : '',
    }),
  }
}
