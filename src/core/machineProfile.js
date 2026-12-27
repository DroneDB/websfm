// The machine profile: what this computer's GPU and CPU do in each step, measured once and
// read by computeDecision.js. Pure: the text kept in the browser goes in and comes out;
// stores/stepDecision.js keeps it. It identifies a computer, so it is never sent anywhere.
//
//   { key, measuredAt, gpu: { usableVramBytes, uploadBps, readbackBps, maxBufferBytes },
//     rates: { <step>: { gpu, cpu, both?: { gpu, cpu }, atMost?: { gpu, cpu },
//                        workers?, unitCost?: { gpu, cpu } } } }
//
// A rate is in units each second, with the threads the step really uses; null for a
// processor that did not finish its unit in the time limit, and then `atMost` holds the
// rate it stayed under. `workers` and `unitCost` say what it was measured with: how many
// workers, and what one unit costs each processor, in numbers that only compare with those
// of other work of the step. Work far from that is measured again (computeDecision.js
// ratesFor).

/** What a profile is valid for: a change of any of these measures it again. */
export const profileKey = ({ vendor = '', architecture = '', browser = '', engine = '' }) =>
  [vendor, architecture, browser, engine].join('|')

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const isRate = (r) => r === null || (Number.isFinite(r) && r > 0)
const isCount = (n) => n === undefined || (Number.isFinite(n) && n > 0)
const isPair = (p) => p === undefined || (isObject(p) && isRate(p.gpu ?? null) && isRate(p.cpu ?? null))

const isProfile = (p) =>
  isObject(p) &&
  typeof p.key === 'string' &&
  isObject(p.rates) &&
  Object.values(p.rates).every(
    (e) =>
      isObject(e) &&
      isRate(e.gpu) &&
      isRate(e.cpu) &&
      isPair(e.both) &&
      isPair(e.atMost) &&
      isCount(e.workers) &&
      isPair(e.unitCost),
  )

/**
 * The kept text → { profile, broken }: the profile when it is one for `key`, else null.
 * `broken`: it cannot be read, and is to be deleted.
 */
export function readProfile(text, key) {
  if (text == null) return { profile: null, broken: false }
  let p = null
  try {
    p = JSON.parse(text)
  } catch {
    /* not JSON: broken */
  }
  if (!isProfile(p)) return { profile: null, broken: true }
  return { profile: p.key === key ? p : null, broken: false }
}

/**
 * `profile` (or a new one for `key`) with the measured rates of `step`. `work` = { workers,
 * unitCost }: what they were measured with, where the step says it.
 */
export function withRates(profile, key, step, rates, measuredAt, { workers, unitCost } = {}) {
  const kept = profile?.key === key ? profile : null
  const entry = { ...rates, ...(workers && { workers }), ...(unitCost && { unitCost }) }
  return {
    key,
    measuredAt,
    gpu: kept?.gpu ?? { usableVramBytes: null, uploadBps: null, readbackBps: null, maxBufferBytes: null },
    rates: { ...kept?.rates, [step]: entry },
  }
}
