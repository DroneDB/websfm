// The course of a campaign: in each session (one night when times are measured) a warm-up
// pair, then blocks of four runs, each block inside one session. Everything it touches
// (clock, sensors, GPU lock, the run itself) comes from outside, and what is done already is
// read from the records.

import { blockRuns, variantRuns, warmupRuns } from './plan.mjs'
import { completeBlocks, machineReadings, outcomeOf, SCHEMA, stagesOf } from './records.mjs'
import { LOSS_LIMIT } from './compare.mjs'
import { nightWindow, waitForQuiet } from './quiet.mjs'

/** Attempts of one block (or of the warm-up) before runs that are rejected stop the campaign. */
export const MAX_ATTEMPTS = 3
// The wait between two runs, mostly for the load average to fall again.
const SETTLE_MS = 150_000
const MARGIN = 1.1
/**
 * How much of an octree build measured from its input the opening of the project may run
 * beside: a slowdown of up to twice in that share changes the time by at most half of it, so
 * it cannot make or hide the loss that a time campaign must exclude.
 */
export const MAX_OPENING_SHARE = LOSS_LIMIT.time

const SAME_ENVIRONMENT = ['browser', 'driver', 'adapter', 'kernel']

const nightName = (night) => {
  const d = new Date(night.startMs)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}

const longestRun = (records, plan) => {
  const durations = records
    .filter((r) => r.result.state === 'ok')
    .map((r) => Date.parse(r.finishedAt) - Date.parse(r.startedAt))
  return durations.length ? Math.max(...durations) : (plan.runMinutes ?? 0) * 60_000
}

// Why the time of an octree built while a project was opened does not count, or null.
function openingBeside(stages) {
  for (const [key, s] of Object.entries(stages)) {
    if (!/^octree(\[|$)/.test(key)) continue
    if (s.overlapSeconds == null || !s.wallSeconds) return `how long the opening ran beside ${key} is not known`
    const share = s.overlapSeconds / s.wallSeconds
    if (share > MAX_OPENING_SHARE) return `the project was still opening during ${(100 * share).toFixed(1)} % of ${key}`
  }
  return null
}

/**
 * @param {object} o
 * @param {object} o.plan readPlan's result, `pairs` fixed
 * @param {object} o.about what every record of the campaign shares:
 *   { campaign, driver, followApp, config, dataset, input, builds: { A, B }, environment }
 * @param {object[]} o.records those of earlier sessions
 * @param {(record: object) => void} o.append
 * @param {{ now: () => number, sleep: (ms: number) => Promise<void> }} o.clock
 * @param {{ read: () => Promise<object> }} o.sensors
 * @param {{ lock: (mhz: number) => void, release: () => void }} o.lock
 * @param {(run: object) => Promise<object>} o.execute runs the bench once: { exit, signal,
 *   result, samples, logTail, folder, startedAtMs, finishedAtMs }
 * @param {() => string | null} [o.driver] the hash of the code that measures, as it is now
 * @param {() => boolean} [o.aborted] a signal asked to stop
 * @returns {Promise<{ state: 'done' | 'not run' | 'failed', reason: string | null }>}
 */
export async function runCampaign({
  plan,
  about,
  records,
  append,
  clock,
  sensors,
  lock,
  execute,
  log,
  driver,
  aborted,
}) {
  const all = [...records]
  const timed = plan.mode === 'time'
  const night = timed ? nightWindow(clock.now(), plan.night) : null
  const variants = plan.variants ?? null
  const blocks = variants ? variants.length : plan.pairs / 2
  const runsOf = (block) => (variants ? variantRuns(block, variants[block].name) : blockRuns(block))
  const stopIfAborted = () => {
    if (aborted?.()) throw new Error('interrupted')
  }
  // The code that measures is part of the measurement: a change of it ends the campaign.
  const stopIfChanged = () => {
    if (driver && driver() !== about.driver)
      throw new Error('the code that measures (scripts/bench) changed during the campaign: start a new one')
  }
  const blockMs = (runs = 4) => runs * (longestRun(all, plan) + SETTLE_MS) * MARGIN
  const notRun = () => ({
    state: 'not run',
    reason:
      `the morning limit: ${completeBlocks(all).size} of ${blocks} blocks done (a block needs about ` +
      `${Math.round(blockMs() / 60_000)} min); start the same command again to go on`,
  })

  // One run and its record; null when the night ends before it may start.
  async function one(run, attempt) {
    let reading
    if (timed) {
      reading = await waitForQuiet({ clock, sensors, night, runMs: longestRun(all, plan), log })
      if (!reading) return null
    } else reading = await sensors.read()
    stopIfAborted()
    stopIfChanged()
    lock.lock(plan.gpuClockMHz)
    log(`run ${run.side}: ${run.warmup ? 'warm-up' : `block ${run.block + 1} of ${blocks}, pair ${run.pair}`}`)
    const out = await execute(run)
    stopIfAborted()
    const machine = machineReadings(out.samples, plan.gpuClockMHz)
    const record = {
      schema: SCHEMA,
      campaign: about.campaign,
      proof: plan.proof,
      mode: plan.mode,
      pairs: plan.pairs,
      ...run,
      attempt,
      night: night ? nightName(night) : null,
      folder: out.folder ?? null,
      startedAt: new Date(out.startedAtMs).toISOString(),
      finishedAt: new Date(out.finishedAtMs).toISOString(),
      driver: about.driver ?? null,
      followApp: about.followApp ?? null,
      build: about.builds[run.side],
      config: about.config,
      dataset: run.variant ? { ...about.dataset, variant: run.variant } : about.dataset,
      input: about.input,
      environment: {
        ...about.environment,
        // The working size of the depth maps: the run's own, else the input's.
        ...(about.input && out.result?.stages?.depth?.maxDim && { maxDim: out.result.stages.depth.maxDim }),
        browser: out.result?.browserVersion ?? null,
        adapter: out.result?.adapter ?? null,
        load1: reading.load1 ?? null,
        cpuTempC: reading.cpuTempC ?? null,
        gpuTempC: reading.gpuTempC ?? null,
        gpuClockMHz: plan.gpuClockMHz,
        ...machine,
      },
      ...stagesOf(out.result, out.samples),
      quality: out.result?.quality ?? null,
      result: outcomeOf(out),
    }
    if (record.result.state === 'ok') {
      const reject = (reason) => (record.result = { ...record.result, state: 'rejected-noise', reason })
      const first = all.find((r) => r.result.state === 'ok')
      const beside = timed && plan.input?.stage === 'octree' ? openingBeside(record.stages) : null
      const changed = SAME_ENVIRONMENT.filter(
        (k) => first && JSON.stringify(first.environment[k]) !== JSON.stringify(record.environment[k]),
      )
      if (changed.length) {
        reject(`changed during the campaign: ${changed.join(', ')}`)
        record.result.fatal = true
      } else if (plan.mode !== 'quality' && !out.samples.length) reject('the sampler gave no readings')
      else if (machine.gpuThrottled) reject('thermal throttling of the GPU')
      else if (timed && machine.gpuThrottled == null) reject('whether the GPU slowed down for heat cannot be read')
      else if (timed && machine.gpuClockHeld == null) reject('the clock of the GPU cannot be read')
      else if (timed && machine.gpuClockHeld === false)
        reject(
          `the GPU ran at another clock than ${plan.gpuClockMHz} MHz while it worked ` +
            `(${machine.gpuClockSeenMHz.min} to ${machine.gpuClockSeenMHz.max} MHz)`,
        )
      else if (beside) reject(beside)
      else if (timed && out.finishedAtMs > night.endMs) reject('ended after the morning limit')
    }
    all.push(record)
    append(record)
    log(`run ${run.side}: ${record.result.state}${record.result.reason ? ` (${record.result.reason})` : ''}`)
    return record
  }

  // Runs that count only together: repeated as a whole when one is rejected.
  async function group(runs, previous) {
    for (let tries = 1; ; tries++) {
      const attempt = 1 + Math.max(0, ...all.filter(previous).map((r) => r.attempt))
      let bad = null
      for (const run of runs) {
        const record = await one(run, attempt)
        if (!record) return notRun()
        if (record.result.state !== 'ok') {
          bad = record.result
          break
        }
      }
      if (!bad) return null
      if (bad.state !== 'rejected-noise' || bad.fatal || tries >= MAX_ATTEMPTS)
        return { state: 'failed', reason: `${bad.state}: ${bad.reason}` }
    }
  }

  try {
    const done = completeBlocks(all)
    // A variants campaign measures no time or memory: nothing has to warm up.
    if (done.size < blocks && !variants) {
      // Every session warms the machine up again; not for a block that would not fit after it.
      if (timed && Math.max(clock.now(), night.startMs) + blockMs(6) >= night.endMs) return notRun()
      const end = await group(warmupRuns(), (r) => r.warmup)
      if (end) return end
    }
    for (let block = 0; block < blocks; block++) {
      if (done.has(block)) continue
      // A block that cannot end before the morning limit does not start.
      if (timed && Math.max(clock.now(), night.startMs) + blockMs() >= night.endMs) return notRun()
      const end = await group(runsOf(block), (r) => r.block === block)
      if (end) return end
    }
    return { state: 'done', reason: null }
  } finally {
    lock.release()
  }
}
