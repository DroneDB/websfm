// The page's side of the memory ledger (core/memLedger.js): the one ledger of the tab,
// what the open project holds in it, and each step's allowance, reservation and messages.
//
// A store run takes a step (withMemoryStep): the run's settings come back with the step's
// own allowance in `memBudgetBytes` (ArrayBuffers) and `ramBudgetBytes` (all of it), so
// the planners read their budget as they always did. Those settings are marked (IN_STEP),
// so a step run inside another keeps the outer one's allowance.

import { createMemLedger, stepAllowance, memoryRefusal, memoryNotice } from '../core/memLedger.js'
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
// is the GPU memory already taken off the allowance.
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
let runtime = () => ({})
let seq = 0

/** What a part of the open project holds on the page: `held()` → { bytes, pool }. */
export const registerHolder = (tag, held) => holders.set(tag, held)

/** The budget of a run whose settings carry none (composables/useComputeSettings.js). */
export const setMemoryRuntime = (provider) => (runtime = provider)

/** Memory something takes outside a step, such as a background build, until released. */
export const holdMemory = (tag, sizes) => ledger.hold(tag, sizes)
export const releaseMemory = (tag) => ledger.release(tag)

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

const hasBudget = (s) => s.memBudgetBytes > 0 || s.ramBudgetBytes > 0 || s.memCapacityBytes > 0

const memoryTuning = () => ({ ...MEMORY_TUNING, ...tuningOverrides('memory') })

function allowanceOf(given, gpu) {
  const tuning = memoryTuning()
  const vram = gpu ? tuning.sharedGpuMiB * 2 ** 20 : 0
  // Inside another step: its allowance is the budget, less this step's GPU memory where
  // the outer one holds no device.
  const taken = given[IN_STEP]
  if (taken !== undefined) {
    const extra = taken ? 0 : vram
    const ramBytes = Math.max(1, given.ramBudgetBytes - extra)
    const poolBytes = Math.min(given.memBudgetBytes, ramBytes)
    const settings = { ...given, memBudgetBytes: poolBytes, ramBudgetBytes: ramBytes, [IN_STEP]: taken || extra }
    return { settings, ramBytes, poolBytes, vramBytes: extra }
  }
  const settings = hasBudget(given) ? given : { ...given, ...runtime() }
  syncHolds()
  let reserved = 0
  for (const tag of steps) {
    const e = ledger.get(tag)
    reserved += e.bytes + e.vram
  }
  const held = ledger.used() - reserved
  let heldPool = 0
  for (const tag of holders.keys()) heldPool += ledger.get(`page:${tag}`).pool
  const a = stepAllowance({
    settings,
    heldBytes: held,
    heldPoolBytes: heldPool,
    reservedBytes: reserved,
    vramBytes: vram,
    defaultBytes: DEFAULT_BUDGET_BYTES,
    tuning,
  })
  const { memCapacityBytes: _total, ...rest } = settings
  return {
    ...a,
    settings: { ...rest, memBudgetBytes: a.poolBytes, ramBudgetBytes: a.ramBytes, [IN_STEP]: a.vramBytes },
  }
}

/** A run's settings with the step's allowance, reserving nothing: for a dialog's
 *  estimate, and for what is decided before the step starts. */
export const stepSettings = (settings = {}, { gpu = false } = {}) => allowanceOf(settings, gpu).settings

// The peak the browser measures for the whole tab (page and workers), where it does: a
// measurement takes seconds, so they follow each other for as long as the step runs.
function measureTab() {
  const perf = globalThis.performance
  let peak = null,
    stopped = false
  if (perf?.measureUserAgentSpecificMemory && globalThis.crossOriginIsolated) {
    ;(async () => {
      while (!stopped) {
        const { bytes } = await perf.measureUserAgentSpecificMemory()
        if (!stopped) peak = Math.max(peak ?? 0, bytes)
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    })().catch(() => {})
  }
  return () => {
    stopped = true
    return peak
  }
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
const NOTICE_SOURCES = { depth: 'Dense', dense: 'Dense', sparse: 'Sparse' }

/**
 * Take a step's memory: its allowance, reserved until `release()`, which also logs what
 * was reserved and measured. `gpu`: the step holds a GPU device. `source`: the log area.
 */
export function openStep(id, settings = {}, { gpu = false, source = 'System' } = {}) {
  const a = allowanceOf(settings, gpu)
  const tag = `step:${id}:${++seq}`
  const sizes = (bytes) => ({ bytes, pool: Math.min(bytes, a.poolBytes), vram: a.vramBytes })
  // A step inside a step has its reservation already.
  if (settings[IN_STEP] === undefined) {
    ledger.hold(tag, sizes(a.ramBytes))
    steps.add(tag)
  }
  const measured = measureTab()
  let planned = null,
    open = true
  return {
    settings: a.settings,
    ramBytes: a.ramBytes,
    poolBytes: a.poolBytes,
    /** The step's projected peak, once it has one: false when it passes the allowance. */
    reserve(bytes) {
      planned = bytes
      if (bytes > a.ramBytes) return false
      if (steps.has(tag)) ledger.hold(tag, sizes(bytes))
      return true
    },
    reduced: (change, needBytes) => showReduced(memoryNotice(id, change, needBytes, a.ramBytes), source),
    /** The error of a step that does not fit (`remedy`: a key of memory.remedy). */
    refusal: (needBytes, remedy, availableBytes = a.ramBytes) =>
      userError(memoryRefusal(id, needBytes, availableBytes, remedy)),
    release() {
      if (!open) return
      open = false
      steps.delete(tag)
      ledger.release(tag)
      const tab = measured()
      const heap = globalThis.performance?.memory?.usedJSHeapSize
      useLog().log(
        `Memory: ${stepName(id)} reserved ${formatBytes(planned ?? a.ramBytes)}` +
          `${planned == null ? ' at most' : ` of the ${formatBytes(a.ramBytes)} it may use`}; measured peak ` +
          (tab != null
            ? `${formatBytes(tab)} for the tab`
            : heap > 0
              ? `not reported for the tab (page heap ${formatBytes(heap)})`
              : 'not reported by this browser') +
          (a.vramBytes ? `; planned GPU memory ${formatBytes(a.vramBytes)}, counted against the budget` : ''),
        'info',
        source,
      )
    },
  }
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
