// The page's side of the memory ledger (core/memLedger.js): the one ledger of the tab,
// what the open project holds in it, and each step's allowance, reservation and messages.
//
// A store run takes a step (withMemoryStep): the run's settings come back with the step's
// own allowance in `memBudgetBytes` (ArrayBuffers) and `ramBudgetBytes` (all of it), so
// the planners read their budget as they always did. Those settings are marked (IN_STEP),
// so a step run inside another keeps the outer one's allowance.

import {
  BUDGET_KEYS,
  createMemLedger,
  stepAllowance,
  memoryRefusal,
  memoryNotice,
  withoutBudget,
} from '../core/memLedger.js'
import { DEFAULT_BUDGET_BYTES } from '../core/dense/memBudget.js'
import { formatBytes } from '../core/formatBytes.js'
import { msg, userError } from '../core/i18n/msg.js'
import { render } from '../core/i18n/index.js'
import { MEMORY_TUNING } from '../core/tuning.js'
import { tuningOverrides } from './tuningOverrides.js'
import { useLog } from '../composables/useLog.js'
import { showToast } from '../composables/useToasts.js'
import { workerNotices, workerPool } from '../workers/noticeBus.js'

// A symbol: an object spread keeps it, and nothing that is saved or posted does. Its value
// is what a step inside needs of the outer one: { vram (the GPU memory its allowance leaves
// out), spare (what the budget has free beside it), idle (the idle workers' heaps that this
// free part leaves out), raise (its reservation, up to a peak) }.
const IN_STEP = Symbol('inStep')
/** What a step run inside another takes from the outer one's settings. */
export const budgetWithin = (s) => ({
  memBudgetBytes: s.memBudgetBytes,
  ramBudgetBytes: s.ramBudgetBytes,
  [IN_STEP]: s[IN_STEP],
})

export const ledger = createMemLedger()
const holders = new Map() // tag → () → { bytes, pool } held on the page
const steps = new Set() // the tags of the running steps' reservations
const running = [] // the open steps, the innermost last: { id, reserve }
const yielding = new Set() // tags of background work, which makes room for a step (holdMemory)
let runtime = () => ({})
let computer = {}
let seq = 0
// Whether the GPU that the steps run on surely takes its memory from the computer's.
let gpuShared = false
// When the first of the running steps opened (workers/noticeBus.js workerPool): a worker
// that took a job since is one of the steps' own.
let stepsSince = Infinity

/** What a part of the open project holds on the page: `held()` → { bytes, pool }. */
export const registerHolder = (tag, held) => holders.set(tag, held)

/** The budget of a run whose settings carry none, and what is known of this computer
 *  (composables/useComputeSettings.js): { automaticBytes, reportedBytes }, of stepAllowance. */
export function setMemoryRuntime(provider, known = {}) {
  runtime = provider
  computer = known
}

/** What stores/gpuStep.js finds of the GPU (core/integratedGpu.js): an integrated one's
 *  planned memory counts in the ledger. */
export const setGpuShared = (shared) => (gpuShared = shared)
const sharesGpu = () => gpuShared || memoryTuning().sharedGpuBytes > 0

/**
 * Memory something takes outside a step until it is released. `yields`: work in the
 * background that keeps to what is free (freeMemory) and gives it back when a step wants
 * it, so a step's allowance does not leave it out.
 */
export function holdMemory(tag, sizes, { yields = false } = {}) {
  if (yields) yielding.add(tag)
  return ledger.hold(tag, sizes)
}
export function releaseMemory(tag) {
  yielding.delete(tag)
  return ledger.release(tag)
}

/**
 * The WebAssembly memories of the pool that no reservation covers, counted when the ledger
 * is read: `idle`, in `workers` that no running step used (they can be ended), and `over`.
 *
 * A worker that a step uses is part of that step's reservation, so its heap leaves `idle`
 * with its first job. A heap that was larger than what the step plans stays so, as a memory
 * never shrinks: the step's jobs run inside it, and only what the used heaps have past the
 * reservations is counted beside them (`over`). Under a tab total the step was opened with
 * the whole heap counted beside its allowance, so what it gets always leaves room for it.
 */
function workerHeaps() {
  const { idle, workers, used } = workerPool.heaps(stepsSince)
  let reserved = 0
  for (const tag of steps) reserved += ledger.get(tag).bytes
  return { idle, workers, over: Math.max(0, used - reserved) }
}
const WORKERS = 'workers' // the ledger's entry for them

function syncHolds() {
  for (const [tag, held] of holders) ledger.hold(`page:${tag}`, held())
  const heaps = workerHeaps()
  ledger.hold(WORKERS, { bytes: heaps.idle + heaps.over, pool: 0 })
  return heaps
}

/** → { bytes, pool }: what the open project holds on the page now. */
export function pageHeld() {
  syncHolds()
  let bytes = 0,
    pool = 0
  for (const tag of holders.keys()) {
    const e = ledger.get(`page:${tag}`)
    bytes += e.bytes
    pool += e.pool
  }
  return { bytes, pool }
}

const hasBudget = (s) => BUDGET_KEYS.some((key) => s[key] > 0)

const memoryTuning = () => ({ ...MEMORY_TUNING, ...tuningOverrides('memory') })

// `withoutIdle`: as it is once the idle workers are ended (roomForStep).
function allowanceOf(given, gpu, { heldWithin = false, withoutIdle = false } = {}) {
  const tuning = memoryTuning()
  const vram = gpu ? tuning.sharedGpuBytes : 0
  // Inside another step: its allowance is the budget, less this step's GPU memory where
  // the outer one holds no device and the budget has no room for it beside the two.
  const outer = given[IN_STEP]
  if (outer) {
    const extra = outer.vram ? 0 : vram
    const free = outer.spare + (withoutIdle ? Math.min(outer.idle, workerHeaps().idle) : 0)
    const ramBytes = Math.max(1, given.ramBudgetBytes - Math.max(0, extra - free))
    const poolBytes = Math.min(given.memBudgetBytes, ramBytes)
    const spare = Math.max(0, free - extra)
    const inStep = { ...outer, vram: outer.vram || extra, spare }
    const settings = { ...given, memBudgetBytes: poolBytes, ramBudgetBytes: ramBytes, [IN_STEP]: inStep }
    return { settings, ramBytes, poolBytes, freeBytes: ramBytes + spare, vramBytes: extra }
  }
  const settings = hasBudget(given) ? given : { ...given, ...runtime() }
  const heaps = syncHolds()
  let reserved = 0
  for (const tag of steps) {
    const e = ledger.get(tag)
    reserved += e.bytes + e.vram
  }
  let background = 0
  for (const tag of yielding) {
    const e = ledger.get(tag)
    background += e ? e.bytes + e.vram : 0
  }
  const held = ledger.used() - reserved - background - ledger.get(WORKERS).bytes
  let heldPool = 0
  for (const tag of holders.keys()) heldPool += ledger.get(`page:${tag}`).pool
  const a = stepAllowance({
    settings,
    heldBytes: held,
    heldPoolBytes: heldPool,
    idleBytes: heaps.over + (withoutIdle ? 0 : heaps.idle),
    reservedBytes: reserved,
    vramBytes: vram,
    heldWithin,
    ...computer,
    defaultBytes: DEFAULT_BUDGET_BYTES,
    tuning,
  })
  // A budget that is one step's working memory leaves the idle heaps out of nothing.
  const idle = settings.memCapacityBytes > 0 && !withoutIdle ? heaps.idle : 0
  const inStep = { vram: a.vramBytes, spare: a.spareBytes, idle, raise: null }
  return {
    ...a,
    settings: {
      ...withoutBudget(settings),
      memBudgetBytes: a.poolBytes,
      ramBudgetBytes: a.ramBytes,
      [IN_STEP]: inStep,
    },
  }
}

/** A run's settings with the step's allowance, reserving nothing: for a dialog's
 *  estimate, and for what is decided before the step starts. The step ends idle workers
 *  that are in its way, so they take nothing off. */
export const stepSettings = (settings = {}, { gpu = false } = {}) =>
  allowanceOf(settings, gpu, { withoutIdle: true }).settings

/**
 * The allowance of a step that opens. Where the heaps of idle workers would make it
 * smaller, they are ended first: the result is the same, so nothing is said beyond the
 * log. Where there is room they stay, as a new worker loads its modules again and may need
 * a new GPU device. A worker with a job, or one that a running step used and may keep its
 * state in between two calls, is never ended.
 */
function roomForStep(id, given, gpu, { heldWithin, takesFree, source }) {
  const kept = allowanceOf(given, gpu, { heldWithin })
  const { idle, workers } = workerHeaps()
  if (!idle) return kept
  const most = takesFree ? 'freeBytes' : 'ramBytes'
  const without = allowanceOf(given, gpu, { heldWithin, withoutIdle: true })[most]
  const heaps = `idle workers (${workers}) hold ${formatBytes(idle)} of WebAssembly memory`
  const say = (text) => useLog().log(`Memory: ${heaps}; ${text}`, 'debug', source)
  if (without <= kept[most]) {
    say(`kept, as ${stepName(id)} has its ${formatBytes(kept.ramBytes)} beside them`)
    return kept
  }
  const outer = given[IN_STEP]
  if (outer) {
    const freed = Math.min(outer.idle, idle)
    outer.spare += freed
    outer.idle -= freed
  }
  endIdleBesideSteps()
  say(`ended, as ${stepName(id)} would have ${formatBytes(kept[most])} instead of ${formatBytes(without)} beside them`)
  return allowanceOf(given, gpu, { heldWithin })
}

/** End the idle workers that no running step used: what they hold goes back, on the GPU too. */
export const endIdleBesideSteps = () => workerPool.endIdle(stepsSince)

/** What the work in the background held under `tag` may take in all now, in ArrayBuffers:
 *  the budget beside what the tab and other such work hold and the running steps reserved,
 *  and no more than one step's share. */
export function freeMemory(tag = null) {
  let others = 0
  for (const t of yielding) if (t !== tag) others += ledger.get(t).bytes
  return Math.max(0, allowanceOf({}, false).poolBytes - others)
}

/**
 * The projected peak of the running step `id`, reported from where its plan is made: a
 * worker (it emits 'reserve' with the same fields) or a function deep in the run. What the
 * parts of a run hold side by side is one figure. → whether it is inside the allowance
 * (true where no such step runs: a worker op called on its own).
 */
export function reserveFor({ step: id, bytes, vramBytes }) {
  const step = running.findLast((s) => s.id === id)
  step?.planGpu(vramBytes)
  return step && bytes != null ? step.reserve(bytes) : true
}

const stepName = (id) => render(msg(`memory.step.${id}`))

const REDUCED = { vram: 'memory.reducedVram', buffer: 'memory.reducedBuffer', binding: 'memory.reducedBuffer' }
/** Show a step's reduced result (core/memLedger.js memoryNotice), before it starts. */
export function showReduced(notice, source = 'System') {
  const { step, change, need, available, limit } = notice
  const text = msg(REDUCED[limit] ?? 'memory.reduced', { change, need, available })
  useLog().log(`${stepName(step)}: ${render(text)}`, 'warn', source)
  showToast(msg('memory.toast.reduced', { step: msg(`memory.step.${step}`) }), {
    detail: text,
    kind: 'info',
    ms: 10_000,
  })
}

/** A failed run's error, if it is a refusal for want of memory or of storage for the files
 *  that stand in for it: also shown as a notice. */
export function showRefusal(err) {
  const { key, params } = err?.msg ?? {}
  const files = key === 'memory.filesFull'
  if (!files && key !== 'memory.refused' && key !== 'memory.stopped') return false
  const { step, need, available, remedy } = params
  showToast(msg(files ? 'memory.toast.filesFull' : 'memory.toast.refused', { step }), {
    detail: files ? err.msg : msg('memory.refusedOver', { need, available, remedy }),
    kind: 'error',
    ms: 15_000,
  })
  return true
}

// A worker's notices (computeClient.js).
workerNotices.handler = (notice) => showReduced(notice, NOTICE_SOURCES[notice.step] ?? 'Products')
workerNotices.reserve = reserveFor
workerNotices.wasm = (bytesSince) => {
  for (const step of running) step.wasm = Math.max(step.wasm, bytesSince(step.since))
}
const NOTICE_SOURCES = { depth: 'Dense', dense: 'Dense', sparse: 'Sparse' }

/**
 * Take a step's memory: its allowance, reserved until `release()`, which also logs what
 * was reserved and what is known of its use. `gpu`: the step holds a GPU device. `source`: the log area.
 * `heldWithin`: under a budget that is one step's working memory (core/memLedger.js
 * stepAllowance), what the open project holds comes out of it.
 * `takesFree`: the step may reserve all that is free (`freeBytes`), for a plan whose result
 * would be worse within its working memory (`ramBytes`).
 */
export function openStep(
  id,
  settings = {},
  { gpu = false, source = 'System', heldWithin = false, takesFree = false } = {},
) {
  const outer = settings[IN_STEP]
  const a = roomForStep(id, settings, gpu, { heldWithin, takesFree, source })
  const most = takesFree ? a.freeBytes : a.ramBytes
  const tag = `step:${id}:${++seq}`
  let planned = null, // this step's projected peak, once it has one
    inside = 0, // the largest peak of a step inside it
    vram = a.vramBytes,
    open = true
  const sync = () => {
    if (!open || outer) return
    const bytes = planned == null ? a.ramBytes : Math.max(planned, inside)
    ledger.hold(tag, { bytes, pool: Math.min(bytes, a.poolBytes), vram })
  }
  if (!outer) {
    if (!steps.size) stepsSince = workerPool.clock()
    steps.add(tag)
    sync()
    // A step inside has this step's reservation, and raises it to its own peak.
    a.settings[IN_STEP].raise = (bytes, gpuBytes) => {
      inside = Math.max(inside, bytes)
      vram = Math.max(vram, gpuBytes)
      sync()
    }
  }
  let gpuPlan = 0 // the largest GPU memory the step's own plan holds (core/vramPlan.js)
  const entry = { id, reserve: null, planGpu: null, wasm: 0, since: workerPool.clock() }
  running.push(entry)
  const step = {
    settings: a.settings,
    ramBytes: a.ramBytes,
    poolBytes: a.poolBytes,
    freeBytes: a.freeBytes,
    /** The step's projected peak, once it has one: false when it passes the allowance, and
     *  then nothing changes. A step whose parts plan one after another keeps the largest. */
    reserve(bytes) {
      if (!(bytes <= most)) return false
      planned = Math.max(planned ?? 0, bytes)
      outer?.raise?.(planned, vram)
      sync()
      return true
    },
    /** The GPU memory the step's plan holds: for the log, and part of the reservation where
     *  the GPU shares the computer's memory. */
    planGpu(bytes) {
      gpuPlan = Math.max(gpuPlan, bytes || 0)
      if (!sharesGpu()) return
      vram = Math.max(vram, gpuPlan)
      outer?.raise?.(planned ?? 0, vram)
      sync()
    },
    /** The GPU memory that the step may plan beside `ramBytes` of its own (its projected peak
     *  so far), where the GPU takes it from the same memory; null: it does not. */
    gpuRoom: (ramBytes = planned ?? 0) => (sharesGpu() ? Math.max(1, a.freeBytes + a.vramBytes - ramBytes) : null),
    /** A reduced result, said before it starts, with the figures of the limit it passed. */
    reduced: (change, needBytes, availableBytes = most, limit = 'memory') =>
      showReduced(memoryNotice(id, change, needBytes, availableBytes, limit), source),
    /** The error of a step that does not fit (`remedy`: a key of memory.remedy). */
    refusal: (needBytes, remedy, availableBytes = most) =>
      userError(memoryRefusal(id, needBytes, availableBytes, remedy)),
    release() {
      if (!open) return
      open = false
      running.splice(running.indexOf(entry), 1)
      if (steps.delete(tag) && !steps.size) stepsSince = Infinity
      ledger.release(tag)
      const bytes = planned == null ? a.ramBytes : Math.max(planned, inside)
      const reserved = formatBytes(bytes)
      const planOf = most < Infinity ? `${reserved} of the ${formatBytes(most)} it may use` : reserved
      // No browser gives a figure for the tab that can be used (workers/wasmMeter.js). The
      // workers' WebAssembly memories are named as what they are, and only where they are
      // the larger part of what was planned: beside a GPU kernel's buffers or plain
      // arrays they would read as a step that took next to nothing.
      useLog().log(
        `Memory: ${stepName(id)} reserved ` +
          `${planned == null ? `at most ${reserved}` : planOf}; ` +
          `the browser gives no measured peak for the tab` +
          (entry.wasm >= bytes / 2 ? `, the workers' WebAssembly memories alone took ${formatBytes(entry.wasm)}` : '') +
          (gpuPlan ? `; planned GPU memory ${formatBytes(gpuPlan)}` : '') +
          (vram ? `; ${formatBytes(vram)} of GPU memory counted against the budget` : ''),
        'info',
        source,
      )
    },
  }
  entry.reserve = step.reserve
  entry.planGpu = step.planGpu
  return step
}

/** `run(step)` within a step's memory (openStep), released however it ends. */
export async function withMemoryStep(id, settings, options, run) {
  const step = openStep(id, settings, options)
  try {
    return await run(step)
  } catch (err) {
    showRefusal(err)
    throw err
  } finally {
    step.release()
  }
}
