// The machine profile: what this computer's GPU and CPU do in each step, measured once and
// read by computeDecision.js. Pure: the text kept in the browser goes in and comes out;
// stores/stepDecision.js keeps it. It identifies a computer, so it is never sent anywhere.
//
//   { key, measuredAt, gpu: { usableVramBytes, uploadBps, readbackBps, maxBufferBytes },
//     rates: { <step>: { gpu, cpu, both?: { gpu, cpu }, atMost?: { gpu, cpu },
//                        workers?, unitCost?: { gpu, cpu }, others?: [entry, …] } },
//     chosen?: { <step>: [{ backend, unitCost? }, …] } }
//
// A rate is in units each second, with the threads the step really uses; null for a
// processor that did not finish its unit in the time limit, and then `atMost` holds the
// rate it stayed under. `workers` and `unitCost` say what it was measured with: how many
// workers, and what one unit costs each processor, in numbers that only compare with those
// of other work of the step. An entry holds for work near that (workDistance); `others` are
// the entries of other work, the newest first, so that projects of two sizes in turn are
// each measured once. `failed` ({ gpu }: the cause) is only in what a session remembers.
// `chosen`, for a step whose processors give different results: the processor that followed
// from the rates, for each size of work, the newest first. It outlives the rates, which go
// with the build of the engine and the browser, so that a new measurement is weighed against
// what the projects of this computer have been made with.

import { COMPUTE_TUNING } from './tuning.js'

/** What a profile is valid for: a change of any of these measures it again. */
export const profileKey = ({ vendor = '', architecture = '', browser = '', engine = '' }) =>
  [vendor, architecture, browser, engine].join('|')
const sameAdapter = (a, b) => a.split('|', 2).join('|') === b.split('|', 2).join('|')

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const isRate = (r) => r === null || (Number.isFinite(r) && r > 0)
const isCount = (n) => n === undefined || (Number.isFinite(n) && n > 0)
const isPair = (p) => p === undefined || (isObject(p) && isRate(p.gpu ?? null) && isRate(p.cpu ?? null))

const isEntry = (e) =>
  isObject(e) &&
  isRate(e.gpu) &&
  isRate(e.cpu) &&
  isPair(e.both) &&
  isPair(e.atMost) &&
  isCount(e.workers) &&
  isPair(e.unitCost) &&
  (e.others === undefined || (Array.isArray(e.others) && e.others.every(isEntry)))

const isChosen = (list) =>
  Array.isArray(list) && list.every((c) => isObject(c) && typeof c.backend === 'string' && isPair(c.unitCost))

const isProfile = (p) =>
  isObject(p) &&
  typeof p.key === 'string' &&
  isObject(p.rates) &&
  Object.values(p.rates).every(isEntry) &&
  (p.chosen === undefined || (isObject(p.chosen) && Object.values(p.chosen).every(isChosen)))

// The entries a step keeps at most.
const MAX_ENTRIES = 8

/** Of `entries`, the one of the work nearest to `work`, at most `factor` times larger or
 *  smaller, or null. */
export function nearestTo(work, entries, factor = COMPUTE_TUNING.remeasureFactor) {
  let nearest = null,
    distance = factor
  for (const e of entries) {
    const d = workDistance(e, work)
    if (d < distance || (!nearest && d === distance)) [nearest, distance] = [e, d]
  }
  return nearest
}

// The entries that stay beside a new one: those of other work.
const besides = (entry, entries) =>
  entries.filter((e) => workDistance(e, entry) > COMPUTE_TUNING.remeasureFactor).slice(0, MAX_ENTRIES - 1)

/** The entries of a step, the newest first. */
export const entriesOf = (entry) => (entry ? [entry, ...(entry.others ?? [])] : [])

/** How much more, or less, one work's unit costs than another's: the larger ratio of the two
 *  processors, 1 where they are alike or do not say, Infinity for another number of workers. */
export function workDistance(a, b) {
  if (a.workers > 0 && b.workers > 0 && a.workers !== b.workers) return Infinity
  const ratio = (side) => {
    const x = a.unitCost?.[side],
      y = b.unitCost?.[side]
    return x > 0 && y > 0 ? Math.max(x / y, y / x) : 1
  }
  return Math.max(ratio('gpu'), ratio('cpu'))
}

/**
 * The kept text → { profile, broken }: the profile when it is one for `key`, else null; of
 * another browser version or build with the same adapter, what was chosen, with no rates.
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
  if (p.key === key) return { profile: p, broken: false }
  const chosen = sameAdapter(p.key, key) && p.chosen
  return { profile: chosen ? { key, rates: {}, chosen } : null, broken: false }
}

/**
 * `profile` (or a new one for `key`) with the measured rates of `step`. `work` = { workers,
 * unitCost }: what they were measured with, where the step says it. They take the place of
 * the entry of work like it; the entries of other work stay.
 */
export function withRates(profile, key, step, rates, measuredAt, { workers, unitCost } = {}) {
  const kept = profile?.key === key ? profile : null
  const entry = { ...rates, ...(workers && { workers }), ...(unitCost && { unitCost }) }
  const others = besides(entry, entriesOf(kept?.rates?.[step])).map(({ others: _, ...e }) => e)
  return {
    ...kept,
    key,
    measuredAt,
    gpu: kept?.gpu ?? { usableVramBytes: null, uploadBps: null, readbackBps: null, maxBufferBytes: null },
    rates: { ...kept?.rates, [step]: { ...entry, ...(others.length && { others }) } },
  }
}

/** `profile` with `backend` as what `step` runs on for work of this `unitCost`, whatever the
 *  number of workers. */
export function withChosen(profile, step, backend, { unitCost } = {}) {
  const entry = { backend, ...(unitCost && { unitCost }) }
  const list = [entry, ...besides(entry, profile.chosen?.[step] ?? [])]
  return { ...profile, chosen: { ...profile.chosen, [step]: list } }
}
