// A store run's decision between GPU and CPU (core/computeDecision.js): the machine
// profile this browser keeps (core/machineProfile.js), the debug flags, and the measuring
// of rates the profile lacks. The profile stays in this browser's storage.

import {
  CPU,
  GPU,
  decide,
  decideAfterCheck,
  isChoice,
  leastCpuRate,
  measuringPays,
  ratesFor,
} from '../core/computeDecision.js'
import { profileKey, readProfile, withChosen, withGpu, withRates } from '../core/machineProfile.js'
import { describeBrowser } from '../core/systemSummary.js'
import { COMPUTE_TUNING } from '../core/tuning.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { adapterFields } from '../workers/gpu/softwareAdapter.js'
import { prefGet, prefRemove, prefSet } from '../utils/localPrefs.js'
import { applyTuningOverrides } from './tuningOverrides.js'

const PROFILE_KEY = 'websfm.compute.machineProfile'

// The values of the `compute.force.<step>` flags.
export const FORCED = { gpu: GPU, cpu: CPU }

// What this session measured and does not keep, in the shape of a profile: a processor that
// passed its time limit or failed may have been held up by something else.
let session = null

/** What is kept for `key` (readProfile), or null. A profile that cannot be read goes. */
export function loadProfile(key) {
  const { profile, broken } = readProfile(prefGet(PROFILE_KEY), key)
  if (broken) prefRemove(PROFILE_KEY)
  return profile
}

const saveProfile = (profile) => prefSet(PROFILE_KEY, JSON.stringify(profile))

// The build of the compute workers that a profile is valid for. A dev server gives every
// state of the code the same address, so there each start of the page is a build of its own.
const PAGE_START = Date.now()
const buildOf = (engine) => (import.meta.env?.DEV ? `${engine} ${PAGE_START}` : engine)

async function browserVersion() {
  let hints = null
  try {
    hints = await globalThis.navigator?.userAgentData?.getHighEntropyValues(['fullVersionList'])
  } catch {
    /* the user-agent string stands for it */
  }
  return describeBrowser(globalThis.navigator?.userAgent, hints).browser
}

/** The key of this computer's profile: `gpu` { vendor, architecture } and `engine`, the
 *  build of the compute workers. */
export const machineKey = async ({ vendor, architecture }, engine) =>
  profileKey({ vendor, architecture, browser: await browserVersion(), engine: buildOf(engine) })

/** Keep what was measured of the GPU under `key` (core/machineProfile.js withGpu). */
export function saveGpu(key, gpu) {
  saveProfile(withGpu(loadProfile(key), key, gpu, new Date().toISOString()))
}

/** The GPU's name (`adapter` null: none) and the key this computer's profile is kept under. */
export async function machineFor(engine, adapter) {
  const { vendor, architecture } = adapter ? adapterFields(adapter.info) : {}
  const name = adapter ? [vendor, architecture].filter(Boolean).join(' ') || 'unnamed' : null
  const key = await machineKey({ vendor, architecture }, engine)
  return { name, key }
}

/** The kept profile of `key`, with what this session measured and does not keep. */
export function knownProfile(key) {
  const kept = loadProfile(key)
  if (session?.key !== key) return kept
  return { ...kept, key, rates: { ...kept?.rates, ...session.rates } }
}

/**
 * Keep the measured rates of `step` under `key`: for this session only where a processor
 * passed its time limit or failed. → `profile` with them, and with all that this session
 * found of other steps: a step that asks for two of them (the depth methods) decides on both.
 */
export function keepRates(key, step, rates, work, profile) {
  const rated = (profile) => withRates(profile, key, step, rates, new Date().toISOString(), work)
  let kept = null
  if (rates.atMost || rates.failed) session = rated(session)
  else {
    if (session?.key === key) delete session.rates[step]
    kept = rated(loadProfile(key))
    saveProfile(kept)
  }
  const found = session?.key === key ? session.rates : null
  return { ...profile, ...kept, key, rates: { ...profile?.rates, ...kept?.rates, ...found } }
}

/**
 * Where a step runs. `work`: core/computeDecision.js, without `processors`. `engine`: the
 * build of the compute workers. `useGpu`: Settings ▸ Compute. `measure({ limitMs,
 * leastCpu })` → the profile entry of this step, or null when it could not be measured;
 * called, before the processor of any unit is fixed, when the profile has none for work like
 * this and measuring can pay for the run. leastCpu(the GPU's rate): below it the CPU's rate
 * changes nothing. The decision then follows from the entry, which is kept: for this session
 * only where a processor passed its limit or failed, until one passes for another work. With
 * `keepsChoice` the processor of the work is kept too.
 * → the decision, with `adapter` (the GPU's name, or null), `measured` (the rates
 * just measured, or null) and `rates` (what is known of the speed for this work, or null).
 * A step that measures on units of its own run gives no `measure`: where the profile has
 * nothing, the decision has `check(rates, started)`, which keeps `rates` (an entry, as
 * `measure` gives) → the decision for the units that remain, `started` the processor the run
 * began on (computeDecision.js decideAfterCheck).
 */
export async function planStep(step, work, { engine, useGpu, measure, log, source }) {
  const flags = applyTuningOverrides('compute', COMPUTE_TUNING, (m) => log(m, 'info', source))
  const adapter = useGpu ? await requestGpuAdapter() : null
  const stepWork = {
    ...work,
    processors: adapter ? [GPU, CPU] : [CPU],
    remeasureFactor: flags.remeasureFactor,
    switchMargin: flags.switchMargin,
    measureCostS: flags.measureCostS,
  }
  const flag = step.replace(/-(\w)/g, (_, c) => c.toUpperCase())
  const budget = { forced: FORCED[flags.force[flag]] ?? null }
  let name = null,
    key = null
  if (adapter) ({ name, key } = await machineFor(engine, adapter))
  let profile = key && loadProfile(key)
  // What this session found of the work; for a run too small to be measured, of any work.
  if (key && session?.key !== key) session = null
  const found = key && ratesFor(step, measuringPays(stepWork) ? stepWork : {}, session)
  if (found) profile = { ...profile, key, rates: { ...profile?.rates, [step]: found } }
  let decision = decide(step, stepWork, profile, budget)
  let measured = null
  if (decision.probe && key && measure) {
    const leastCpu = (gpu) => leastCpuRate(step, stepWork, profile, gpu)
    measured = await measure({ limitMs: flags.measureLimitS * 1000, leastCpu })
    if (measured) {
      profile = keepRates(key, step, measured, work, profile)
      decision = decide(step, stepWork, profile, budget)
    }
  }
  if (key && work.keepsChoice && isChoice(decision))
    saveProfile(withChosen(loadProfile(key) ?? profile, step, decision.backend, work))
  const check = (rates, started) =>
    decideAfterCheck(step, stepWork, keepRates(key, step, rates, work, profile), budget, started)
  return {
    ...decision,
    adapter: name,
    measured,
    rates: ratesFor(step, stepWork, profile),
    ...(decision.probe && key && !measure && { check }),
  }
}

/** What a step's log line says of its decision, after the units each processor took. */
export const decisionText = ({ adapter, workers, batch, tilePx, reason }) =>
  `adapter ${adapter ?? 'none'}, ${workers.toLocaleString('en')} workers, ${batch.toLocaleString('en')} at a time ` +
  `in each` +
  (tilePx ? `, ${tilePx.toLocaleString('en')} px` : '') +
  ` (reason ${reason})`
