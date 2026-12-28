// The one memory ledger of the tab (pure). Its capacity is the memory budget: everything
// the tab holds (the open project's clouds, products and caches), its workers and their
// WebAssembly memories, and, where the GPU shares the computer's memory, what a step puts
// on the GPU. Beside it, the ArrayBuffers of the tab have a pool of their own
// (core/bufferLimit.js TAB_BUFFER_POOL_BYTES), whatever the budget.
//
// A step asks what it may use (stepAllowance), plans itself within that, reserves its
// peak and releases it when it ends, however it ends. What does not fit is answered in
// this order (planWithReductions): a plan with an equal result, blocks, a plan that
// changes the result (said before the start), and only then a refusal.

import { TAB_BUFFER_POOL_BYTES } from './bufferLimit.js'
import { formatBytes } from './formatBytes.js'
import { msg } from './i18n/msg.js'
import { MEMORY_TUNING } from './tuning.js'

const GiB = 1024 ** 3
const MiB = 1024 ** 2
const amount = (v) => Math.max(0, Number(v) || 0) // not `v | 0`: it wraps 2–4 GiB negative

/**
 * Entries by tag: what the tab holds, and what running steps reserved. `hold` records
 * either (never refused: a step is checked against its allowance before it reserves).
 * `pool` is the part in the tab's ArrayBuffers (all of it unless said otherwise). `track`
 * is `hold` for a plain figure. Setting a live tag again replaces its size; releasing an
 * unknown one does nothing, so clean-up on any path is safe.
 */
export function createMemLedger() {
  const entries = new Map() // tag → { bytes, pool, vram }
  let peak = 0
  const sum = (key) => {
    let n = 0
    for (const e of entries.values()) n += e[key]
    return n
  }
  const used = () => sum('bytes') + sum('vram')
  const set = (tag, { bytes = 0, pool = bytes, vram = 0 } = {}) => {
    entries.set(tag, { bytes: amount(bytes), pool: amount(pool), vram: amount(vram) })
    peak = Math.max(peak, used())
    return used()
  }
  return {
    hold: set,
    track: (tag, bytes) => set(tag, { bytes }),
    release(tag) {
      entries.delete(tag)
      return used()
    },
    get: (tag) => entries.get(tag) ?? null,
    used,
    peak: () => peak,
    size: () => entries.size,
  }
}

// ── The budget as a tab total ────────────────────────────────────────────────────

// MEMORY_TUNING.workingPoints: [budget GiB, a step's working GiB], from (0, 0), straight
// between the points and one GiB for one past the last. What is left of a budget beside
// the working part is for the open project and the tab itself.
function interpolate(x, points, from, to) {
  let a = [0, 0]
  for (const p of points) {
    if (x <= p[from]) return a[to] + ((x - a[from]) * (p[to] - a[to])) / (p[from] - a[from])
    a = p
  }
  return a[to] + (x - a[from])
}

/** The most a step works with under a tab budget of `capacityBytes`. */
export const workingBytesFor = (capacityBytes, points = MEMORY_TUNING.workingPoints) =>
  interpolate(amount(capacityBytes) / GiB, points, 0, 1) * GiB

/** The tab budget whose steps work with `workingBytes`: the inverse of workingBytesFor. */
export const capacityForWorking = (workingBytes, points = MEMORY_TUNING.workingPoints) =>
  interpolate(amount(workingBytes) / GiB, points, 1, 0) * GiB

/**
 * The automatic tab budget on a computer that reports `reportedGB` of memory (null: it
 * reports none, and gets that of the smallest class). Never less than the first of
 * MEMORY_TUNING.deviceTotals, below which no step would have room.
 */
export function deviceTotalBytes(reportedGB, { deviceTotals, unknownDeviceTotalGB } = MEMORY_TUNING) {
  if (!(reportedGB > 0)) return unknownDeviceTotalGB * GiB
  return Math.max(deviceTotals[0][1], interpolate(reportedGB, deviceTotals, 0, 1)) * GiB
}

/**
 * What a step may use. `settings` carry the budget in one of two meanings:
 *  - `memCapacityBytes`: the tab's total. A step gets what is left beside what the tab
 *    holds (`heldBytes`, the heaps of idle workers in `idleBytes`, the other reservations
 *    in `reservedBytes`) and the tab itself, and no more than the working memory of that
 *    total (`memWorkingBytes` where the budget names it, else workingBytesFor): the rest is
 *    room for the project to grow into. A step whose result gets worse within that may take
 *    all that is free instead (`freeBytes`), never to be faster.
 *  - without it, `ramBudgetBytes` / `memBudgetBytes` are the working memory of one step
 *    (a budget stored or given with that meaning): the step gets it whole, and the total
 *    is that plus what the tab holds. A step that has always planned beside the open
 *    project says so (`heldWithin`): what is held then comes off its working memory. The
 *    idle workers' heaps never do: such a value was always beside them. It never said what
 *    a computer has, so what is free then is what the automatic total (`automaticBytes`)
 *    leaves, or the step's own memory where that is more and the memory the computer
 *    reports (`reportedBytes`) has room for it.
 * `vramBytes`: the step's GPU memory, where the GPU shares the computer's. It comes out
 * of the room beside the working memory first.
 * → { ramBytes (all the step may use), poolBytes (of it in ArrayBuffers), freeBytes (all
 *     that is free for it), capacityBytes, heldBytes, vramBytes, spareBytes (free beside
 *     the step under a tab total) }
 */
export function stepAllowance({
  settings = {},
  heldBytes = 0,
  heldPoolBytes = 0,
  idleBytes = 0,
  reservedBytes = 0,
  vramBytes = 0,
  heldWithin = false,
  defaultBytes = 2 * GiB,
  tuning = MEMORY_TUNING,
  automaticBytes = deviceTotalBytes(null, tuning),
  reportedBytes = Infinity,
}) {
  const base = tuning.tabBaseMiB * MiB
  const buffers = amount(settings.memBudgetBytes)
  const working = Math.max(amount(settings.ramBudgetBytes), buffers) || defaultBytes
  const total = amount(settings.memCapacityBytes)
  const held = amount(heldBytes) + amount(reservedBytes)
  const idle = amount(idleBytes)
  const vram = amount(vramBytes)
  const within = heldWithin && !total
  const roomIn = (bytes) => bytes - base - held - idle - vram
  const room = roomIn(total || automaticBytes)
  const ram = total
    ? Math.min(amount(settings.memWorkingBytes) || workingBytesFor(total, tuning.workingPoints), room)
    : working - vram - (within ? held : amount(reservedBytes))
  // At least one byte: 0 reads as "no budget given" further down, and takes a default.
  const ramBytes = Math.max(1, Math.round(ram))
  const pool = Math.min(
    (buffers || ramBytes) - (within ? amount(heldPoolBytes) : 0),
    TAB_BUFFER_POOL_BYTES - tuning.poolMostReservedMiB * MiB,
    TAB_BUFFER_POOL_BYTES - tuning.poolSlackMiB * MiB - amount(heldPoolBytes),
    ramBytes,
  )
  return {
    ramBytes,
    poolBytes: Math.max(1, Math.floor(pool)),
    freeBytes: Math.max(1, Math.round(total ? room : Math.max(room, Math.min(ramBytes, roomIn(reportedBytes))))),
    capacityBytes: total || working + held + idle + base,
    heldBytes: held + idle,
    vramBytes: vram,
    spareBytes: total ? Math.max(0, Math.round(room) - ramBytes) : 0,
  }
}

/**
 * The first plan that fits `availableBytes`, tried in this order:
 *  - `same`: the result is equal (fewer workers, smaller blocks, smaller caches);
 *  - `blocks`: the step in blocks. No step has this yet, so the list is empty everywhere;
 *  - `reduced`: the result changes, which the caller says before it starts.
 * Each attempt is a plan `{ bytes, … }`, or a function that makes one (or null).
 * → { ok: true, kind, plan } or { ok: false, needBytes } (the smallest plan's).
 */
export function planWithReductions(availableBytes, { same = [], blocks = [], reduced = [] } = {}) {
  let needBytes = Infinity
  for (const [kind, attempts] of [
    ['same', same],
    ['blocks', blocks],
    ['reduced', reduced],
  ]) {
    for (const attempt of attempts) {
      const plan = typeof attempt === 'function' ? attempt() : attempt
      if (!plan) continue
      if (plan.bytes <= availableBytes) return { ok: true, kind, plan }
      needBytes = Math.min(needBytes, plan.bytes)
    }
  }
  return { ok: false, needBytes }
}

/** The bytes that the typed arrays of `objects` (not of their children) keep alive, and of
 *  them those in ArrayBuffers (`isShared` arrays are WebAssembly memory, outside the pool).
 *  A buffer counts once and whole: arrays over it share it (two clouds read from one file
 *  do after a reopen), and a small one keeps all of it. Not at all when the buffer is in
 *  `seen`, which gets every buffer counted. */
export function heldArrays(objects, isShared = () => false, seen = new Set()) {
  let bytes = 0,
    pool = 0
  for (const o of objects) {
    for (const a of Object.values(o ?? {})) {
      if (!ArrayBuffer.isView(a) || seen.has(a.buffer)) continue
      seen.add(a.buffer)
      bytes += a.buffer.byteLength
      if (!isShared(a)) pool += a.buffer.byteLength
    }
  }
  return { bytes, pool }
}

/** The settings that carry the memory budget, a property of the computer. */
export const BUDGET_KEYS = ['memBudgetBytes', 'ramBudgetBytes', 'memCapacityBytes', 'memWorkingBytes']

/** A run's settings as a result keeps them: without the machine's memory budget. */
export function withoutBudget(settings) {
  const out = { ...settings }
  for (const key of BUDGET_KEYS) delete out[key]
  return out
}

// ── What a step says ─────────────────────────────────────────────────────────────

const figures = (needBytes, availableBytes) => ({
  need: formatBytes(needBytes),
  available: formatBytes(availableBytes),
})

/** A step does not start, or cannot go on (`started`): what it needs, what there is and what
 *  the user can change (`remedy`, a key of memory.remedy). A message (core/i18n). */
export const memoryRefusal = (step, needBytes, availableBytes, remedy, { started = false } = {}) =>
  msg(started ? 'memory.stopped' : 'memory.refused', {
    step: msg(`memory.step.${step}`),
    remedy: msg(`memory.remedy.${remedy}`),
    ...figures(needBytes, availableBytes),
  })

/** A step's result is reduced so that it fits: `change` (a message) says what changes, and
 *  `limit` what it has to fit: 'memory', or of the GPU its memory ('vram') or the largest
 *  'buffer' or 'binding'. Plain data, so a worker can post it ('notice', stores/memory.js
 *  shows it). */
export const memoryNotice = (step, change, needBytes, availableBytes, limit = 'memory') => ({
  step,
  change,
  limit,
  ...figures(needBytes, availableBytes),
})
