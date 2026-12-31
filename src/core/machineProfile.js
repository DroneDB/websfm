// The machine profile: what this computer's GPU and CPU do in each step, measured once and
// read by computeDecision.js. Pure: the text kept in the browser goes in and comes out;
// stores/stepDecision.js keeps it. It identifies a computer, so it is never sent anywhere.
//
//   { key, measuredAt, gpu: { usableVramBytes, uploadBps, readbackBps, maxBufferBytes },
//     rates: { <step>: { gpu, cpu, atMost?: { gpu, cpu }, crop?: { gpu, cpu },
//                        size?: { gpu, cpu }, workers?, unitCost?: { gpu, cpu },
//                        others?: [entry, …] } },
//     chosen?: { <adapter>: { <step>: [{ backend, unitCost? }, …] } },
//     geomShare?: { gpu, cpu } }
//
// `geomShare`: what the geometric pass of the depth maps took of the first pass's time in the
// last run that made both on one processor.
//
// A rate is in units each second, with the threads the step really uses; null for a
// processor that did not finish its unit in the time limit, and then `atMost` holds the
// rate it stayed under. The depth maps tell no time from such a limit: their entry has `late`
// ({ gpu, cpu }) in place of `atMost`, and `crop` marks a rate measured on a part of a map,
// which no time is told from either (rateProbe.js rateEntry). `size`: the pixels of the maps
// it was measured on, as a small map takes longer for each pixel. `workers` and `unitCost` say what it was measured with: how many
// workers, and what one unit costs each processor, in numbers that only compare with those
// of other work of the step. An entry holds for work near that (workDistance); `others` are
// the entries of other work, the newest first, so that projects of two sizes in turn are
// each measured once. `late` and `failed` ({ gpu }: the cause) are only in what a session
// remembers.
// `chosen`, for a step whose work keeps its processor (computeDecision.js `keepsChoice`): what
// each work last ran on, the newest first. It outlives the rates, which go with the build of
// the engine and the browser, and a change of the adapter, so that a new measurement is
// weighed against what the project has been made with.

import { COMPUTE_TUNING } from './tuning.js'

/** What a profile is valid for: a change of any of these measures it again. */
export const profileKey = ({ vendor = '', architecture = '', browser = '', engine = '' }) =>
  [vendor, architecture, browser, engine].join('|')
const adapterOf = (key) => key.split('|', 2).join('|')

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
const isRate = (r) => r === null || (Number.isFinite(r) && r > 0)
const isCount = (n) => n === undefined || (Number.isFinite(n) && n > 0)
const isPair = (p) => p === undefined || (isObject(p) && isRate(p.gpu ?? null) && isRate(p.cpu ?? null))

const isEntry = (e) =>
  isObject(e) &&
  isRate(e.gpu) &&
  isRate(e.cpu) &&
  isPair(e.atMost) &&
  (e.crop === undefined || isObject(e.crop)) &&
  isPair(e.size) &&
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
  isPair(p.geomShare) &&
  (p.chosen === undefined ||
    (isObject(p.chosen) && Object.values(p.chosen).every((of) => isObject(of) && Object.values(of).every(isChosen))))

// The entries a step keeps at most.
const MAX_ENTRIES = 8
// The works whose processor a step remembers at most. A work is about 80 bytes of the text,
// and one that is run again is the newest, so only projects not opened for long are dropped.
const MAX_CHOSEN = 64

/** Whether the rate of a side (computeDecision.js ratesFor's) tells no time of the work: it was
 *  measured on a part of a piece of it, or on far smaller ones. */
export const tellsNoTime = (rates, side) => !!(rates?.crop?.[side] || rates?.small?.[side])

/** The entries of a step, the newest first. */
export const entriesOf = (entry) => (entry ? [entry, ...(entry.others ?? [])] : [])

const costRatio = (a, b) => {
  const ratio = (side) => {
    const x = a.unitCost?.[side],
      y = b.unitCost?.[side]
    return x > 0 && y > 0 ? Math.max(x / y, y / x) : 1
  }
  return Math.max(ratio('gpu'), ratio('cpu'))
}

/** How much more, or less, one work's unit costs than another's: the larger ratio of the two
 *  processors, 1 where they are alike or do not say, Infinity for another number of workers. */
export const workDistance = (a, b) =>
  a.workers > 0 && b.workers > 0 && a.workers !== b.workers ? Infinity : costRatio(a, b)

// The very same work, whatever its number of workers: that follows from the memory that is
// free, and does not change a result.
const sameWork = (a, b) => costRatio(a, b) === 1

/** How far rates hold from the work they were measured on (workDistance). */
export const reachOf = (work) => (work.keepsChoice ? 1 : (work.remeasureFactor ?? COMPUTE_TUNING.remeasureFactor))

/**
 * The kept text → { profile, broken }: the profile when it is one for `key`; of another key
 * what was chosen, with no rates; else null.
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
  return { profile: p.chosen ? { key, rates: {}, chosen: p.chosen } : null, broken: false }
}

/** `profile` (or a new one for `key`) with what was measured of the GPU ({ usableVramBytes,
 *  uploadBps, readbackBps, maxBufferBytes, probedAt }). */
export function withGpu(profile, key, gpu, measuredAt) {
  const kept = profile?.key === key ? profile : null
  return { ...kept, key, measuredAt, gpu, rates: kept?.rates ?? {} }
}

/** `profile` (or a new one for `key`) with the share of the geometric pass measured on `side`
 *  ('gpu' or 'cpu'). */
export function withGeomShare(profile, key, side, share) {
  const kept = profile?.key === key ? profile : null
  return { ...kept, key, rates: kept?.rates ?? {}, geomShare: { ...kept?.geomShare, [side]: share } }
}

/**
 * `profile` (or a new one for `key`) with the measured rates of `step`. `work`: what they
 * were measured on; its `workers` and `unitCost` are kept, where the step says them. They take
 * the place of the entries they hold for (reachOf); those of other work stay.
 */
export function withRates(profile, key, step, rates, measuredAt, work = {}) {
  const { workers, unitCost } = work
  const kept = profile?.key === key ? profile : null
  const entry = { ...rates, ...(workers && { workers }), ...(unitCost && { unitCost }) }
  const others = entriesOf(kept?.rates?.[step])
    .filter((e) => workDistance(e, entry) > reachOf(work))
    .map(({ others: _, ...e }) => e)
    .slice(0, MAX_ENTRIES - 1)
  return {
    ...kept,
    key,
    measuredAt,
    gpu: kept?.gpu ?? { usableVramBytes: null, uploadBps: null, readbackBps: null, maxBufferBytes: null },
    rates: { ...kept?.rates, [step]: { ...entry, ...(others.length && { others }) } },
  }
}

/** Whether `profile` has rates of this very work, from any number of workers. */
export const isMeasured = (profile, step, work) => entriesOf(profile?.rates?.[step]).some((e) => sameWork(e, work))

const chosenOf = (profile, step) => profile?.chosen?.[adapterOf(profile.key)]?.[step] ?? []

/** What `step` last ran on for this very work, or null. */
export const chosenFor = (profile, step, work) =>
  chosenOf(profile, step).find((e) => sameWork(e, work))?.backend ?? null

/** `profile` with `backend` as what `step` last ran on for `work`. */
export function withChosen(profile, step, backend, { unitCost } = {}) {
  const entry = { backend, ...(unitCost && { unitCost }) }
  const others = chosenOf(profile, step).filter((e) => !sameWork(e, entry))
  const adapter = adapterOf(profile.key)
  const ofAdapter = { ...profile.chosen?.[adapter], [step]: [entry, ...others].slice(0, MAX_CHOSEN) }
  return { ...profile, chosen: { ...profile.chosen, [adapter]: ofAdapter } }
}
