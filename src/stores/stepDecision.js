// A store run's decision between GPU and CPU (core/computeDecision.js): the machine
// profile this browser keeps (core/machineProfile.js), the debug flags, and the measuring
// of rates the profile lacks. The profile stays in this browser's storage.

import { BOTH, CPU, GPU, decide } from '../core/computeDecision.js'
import { profileKey, readProfile, withRates } from '../core/machineProfile.js'
import { describeBrowser } from '../core/systemSummary.js'
import { COMPUTE_TUNING } from '../core/tuning.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { adapterFields } from '../workers/gpu/softwareAdapter.js'
import { prefGet, prefRemove, prefSet } from '../utils/localPrefs.js'
import { applyTuningOverrides } from './tuningOverrides.js'

const PROFILE_KEY = 'websfm.compute.machineProfile'

// The values of the `compute.force.<step>` flags.
export const FORCED = { gpu: GPU, cpu: CPU, both: BOTH }

// What this session measured and does not keep, in the shape of a profile: a processor that
// passed its time limit or failed may have been held up by something else.
let session = null

/** The kept profile when it is one for `key`, else null. One that cannot be read goes. */
export function loadProfile(key) {
  const { profile, broken } = readProfile(prefGet(PROFILE_KEY), key)
  if (broken) prefRemove(PROFILE_KEY)
  return profile
}

/**
 * Keep the measured rates of `step` under `key`, with the `workers` and the `unitCost` of the
 * `work` they were measured on. → the profile with them.
 */
export function saveRates(key, step, rates, work) {
  const profile = withRates(loadProfile(key), key, step, rates, new Date().toISOString(), work)
  prefSet(PROFILE_KEY, JSON.stringify(profile))
  return profile
}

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

/** The GPU's name (`adapter` null: none) and the key this computer's profile is kept under. */
export async function machineFor(engine, adapter) {
  const { vendor, architecture } = adapter ? adapterFields(adapter.info) : {}
  const name = adapter ? [vendor, architecture].filter(Boolean).join(' ') || 'unnamed' : null
  const key = profileKey({ vendor, architecture, browser: await browserVersion(), engine: buildOf(engine) })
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
  let kept = null
  if (rates.atMost || rates.failed) session = withRates(session, key, step, rates, new Date().toISOString(), work)
  else {
    if (session?.key === key) delete session.rates[step]
    kept = saveRates(key, step, rates, work)
  }
  const found = session?.key === key ? session.rates : null
  return { ...profile, ...kept, key, rates: { ...profile?.rates, ...kept?.rates, ...found } }
}

/**
 * Where a step runs. `work`: core/computeDecision.js, without `processors`. `engine`: the
 * build of the compute workers. `useGpu`: Settings ▸ Compute. `measure({ limitMs })` → the
 * profile entry of this step, or null when it could not be measured; called, before any unit
 * of the run starts, when the profile has none for work like this. The decision then follows
 * from it, and it is kept: for this session only where a processor passed its limit or failed.
 * → the decision, with `adapter` (the GPU's name, or null) and `measured` (the rates
 * just measured, or null).
 */
export async function planStep(step, work, { engine, useGpu, measure, log, source }) {
  const flags = applyTuningOverrides('compute', COMPUTE_TUNING, (m) => log(m, 'info', source))
  const adapter = useGpu ? await requestGpuAdapter() : null
  const stepWork = {
    ...work,
    processors: adapter ? [GPU, CPU] : [CPU],
    splitGain: flags.splitGain,
    remeasureFactor: flags.remeasureFactor,
  }
  const flag = step.replace(/-(\w)/g, (_, c) => c.toUpperCase())
  const budget = { forced: FORCED[flags.force[flag]] ?? null, gpuShare: flags.forceGpuShare }
  let name = null,
    key = null
  if (adapter) ({ name, key } = await machineFor(engine, adapter))
  let profile = key && loadProfile(key)
  let decision = decide(step, stepWork, profile, budget)
  let measured = null
  if (decision.probe && key) {
    if (session?.key !== key) session = null
    decision = decide(step, stepWork, { ...profile, rates: session?.rates }, budget)
    if (decision.probe) measured = await measure({ limitMs: flags.measureLimitS * 1000 })
    if (measured) {
      profile = keepRates(key, step, measured, work, profile)
      decision = decide(step, stepWork, profile, budget)
    }
  }
  return { ...decision, adapter: name, measured }
}

/** What a step's log line says of its decision, after the units each processor took. */
export const decisionText = ({ adapter, workers, batch, tilePx, reason }) =>
  `adapter ${adapter ?? 'none'}, ${workers.toLocaleString('en')} workers, ${batch.toLocaleString('en')} at a time ` +
  `in each` +
  (tilePx ? `, ${tilePx.toLocaleString('en')} px` : '') +
  ` (reason ${reason})`
