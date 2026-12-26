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
import { workerNotices } from '../workers/noticeBus.js'

// A symbol: an object spread keeps it, and nothing that is saved or posted does. Its value
// is what a step inside needs of the outer one: { vram (the GPU memory its allowance leaves
// out), spare (what the budget has free beside it), raise (its reservation, up to a peak) }.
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
let seq = 0

/** What a part of the open project holds on the page: `held()` → { bytes, pool }. */
export const registerHolder = (tag, held) => holders.set(tag, held)

/** The budget of a run whose settings carry none (composables/useComputeSettings.js). */
export const setMemoryRuntime = (provider) => (runtime = provider)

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

function syncHolds() {
  for (const [tag, held] of holders) ledger.hold(`page:${tag}`, held())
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

function allowanceOf(given, gpu, heldWithin = false) {
  const tuning = memoryTuning()
  const vram = gpu ? tuning.sharedGpuBytes : 0
  // Inside another step: its allowance is the budget, less this step's GPU memory where
  // the outer one holds no device and the budget has no room for it beside the two.
  const outer = given[IN_STEP]
  if (outer) {
    const extra = outer.vram ? 0 : vram
    const ramBytes = Math.max(1, given.ramBudgetBytes - Math.max(0, extra - outer.spare))
    const poolBytes = Math.min(given.memBudgetBytes, ramBytes)
    const spare = Math.max(0, outer.spare - extra)
    const inStep = { ...outer, vram: outer.vram || extra, spare }
    const settings = { ...given, memBudgetBytes: poolBytes, ramBudgetBytes: ramBytes, [IN_STEP]: inStep }
    return { settings, ramBytes, poolBytes, vramBytes: extra }
  }
  const settings = hasBudget(given) ? given : { ...given, ...runtime() }
  syncHolds()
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
  const held = ledger.used() - reserved - background
  let heldPool = 0
  for (const tag of holders.keys()) heldPool += ledger.get(`page:${tag}`).pool
  const a = stepAllowance({
    settings,
    heldBytes: held,
    heldPoolBytes: heldPool,
    reservedBytes: reserved,
    vramBytes: vram,
    heldWithin,
    defaultBytes: DEFAULT_BUDGET_BYTES,
    tuning,
  })
  const inStep = { vram: a.vramBytes, spare: a.spareBytes, raise: null }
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
 *  estimate, and for what is decided before the step starts. */
export const stepSettings = (settings = {}, { gpu = false } = {}) => allowanceOf(settings, gpu).settings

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
export function reserveFor({ step: id, bytes }) {
  const step = running.findLast((s) => s.id === id)
  return step ? step.reserve(bytes) : true
}

const stepName = (id) => render(msg(`memory.step.${id}`))

/** Show a step's reduced result (core/memLedger.js memoryNotice), before it starts. */
export function showReduced(notice, source = 'System') {
  const { step, change, need, available } = notice
  const text = msg('memory.reduced', { change, need, available })
  useLog().log(`${stepName(step)}: ${render(text)}`, 'warn', source)
  showToast(msg('memory.toast.reduced', { step: msg(`memory.step.${step}`) }), {
    detail: text,
    kind: 'info',
    ms: 10_000,
  })
}

/** A failed run's error, if it is a memory refusal: also shown as a notice. */
export function showRefusal(err) {
  if (err?.msg?.key !== 'memory.refused') return false
  const { step, need, available, remedy } = err.msg.params
  showToast(msg('memory.toast.refused', { step }), {
    detail: msg('memory.refusedOver', { need, available, remedy }),
    kind: 'error',
    ms: 15_000,
  })
  return true
}

// A worker's notices (computeClient.js).
workerNotices.handler = (notice) => showReduced(notice, NOTICE_SOURCES[notice.step] ?? 'Products')
workerNotices.reserve = reserveFor
workerNotices.wasm = (bytes) => {
  for (const step of running) step.wasm = Math.max(step.wasm, bytes)
}
const NOTICE_SOURCES = { depth: 'Dense', dense: 'Dense', sparse: 'Sparse' }

/**
 * Take a step's memory: its allowance, reserved until `release()`, which also logs what
 * was reserved and what is known of its use. `gpu`: the step holds a GPU device. `source`: the log area.
 * `heldWithin`: under a budget that is one step's working memory (core/memLedger.js
 * stepAllowance), what the open project holds comes out of it.
 */
export function openStep(id, settings = {}, { gpu = false, source = 'System', heldWithin = false } = {}) {
  const outer = settings[IN_STEP]
  const a = allowanceOf(settings, gpu, heldWithin)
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
    steps.add(tag)
    sync()
    // A step inside has this step's reservation, and raises it to its own peak.
    a.settings[IN_STEP].raise = (bytes, gpuBytes) => {
      inside = Math.max(inside, bytes)
      vram = Math.max(vram, gpuBytes)
      sync()
    }
  }
  const entry = { id, reserve: null, wasm: 0 }
  running.push(entry)
  const step = {
    settings: a.settings,
    ramBytes: a.ramBytes,
    poolBytes: a.poolBytes,
    /** The step's projected peak, once it has one: false when it passes the allowance, and
     *  then nothing changes. A step whose parts plan one after another keeps the largest. */
    reserve(bytes) {
      if (!(bytes <= a.ramBytes)) return false
      planned = Math.max(planned ?? 0, bytes)
      outer?.raise?.(planned, a.vramBytes)
      sync()
      return true
    },
    /** A reduced result, said before it starts, with the figures of the limit it passed. */
    reduced: (change, needBytes, availableBytes = a.ramBytes) =>
      showReduced(memoryNotice(id, change, needBytes, availableBytes), source),
    /** The error of a step that does not fit (`remedy`: a key of memory.remedy). */
    refusal: (needBytes, remedy, availableBytes = a.ramBytes) =>
      userError(memoryRefusal(id, needBytes, availableBytes, remedy)),
    release() {
      if (!open) return
      open = false
      running.splice(running.indexOf(entry), 1)
      steps.delete(tag)
      ledger.release(tag)
      const bytes = planned == null ? a.ramBytes : Math.max(planned, inside)
      const reserved = formatBytes(bytes)
      // No browser gives a figure for the tab that can be used (workers/wasmMeter.js). The
      // workers' WebAssembly memories are named as what they are, and only where they are
      // the larger part of what was planned: beside a GPU kernel's buffers or plain
      // arrays they would read as a step that took next to nothing.
      useLog().log(
        `Memory: ${stepName(id)} reserved ` +
          `${planned == null ? `at most ${reserved}` : `${reserved} of the ${formatBytes(a.ramBytes)} it may use`}; ` +
          `the browser gives no measured peak for the tab` +
          (entry.wasm >= bytes / 2 ? `, the workers' WebAssembly memories alone took ${formatBytes(entry.wasm)}` : '') +
          (a.vramBytes ? `; planned GPU memory ${formatBytes(a.vramBytes)}, counted against the budget` : ''),
        'info',
        source,
      )
    },
  }
  entry.reserve = step.reserve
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
