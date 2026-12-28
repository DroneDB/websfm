// A second lost device soon after another (core/vramPlan.js limitAfterLoss): Chrome gives
// no GPU again before the page is loaded again. A run with a journal saves what it has,
// the page is loaded again, and the run goes on from the journal without a question
// (composables/useStoppedRuns.js). Once for a run, and once in a tab within RELOAD_GAP_MS,
// so that a GPU that keeps failing never has the page load over and over; else the run
// goes on on the processor.

import { LOSS_WINDOW_MS } from '../core/vramPlan.js'
import { msg, render } from '../core/i18n/index.js'
import { showToast } from '../composables/useToasts.js'

/** Within this time of one, a tab is not loaded again for its GPU. */
export const RELOAD_GAP_MS = 5 * LOSS_WINDOW_MS

// In the tab's own storage, which a reload keeps: the run to go on with, and when the
// page was last loaded again.
const INTENT_KEY = 'websfm.gpu.reload'
const LAST_KEY = 'websfm.gpu.reloadedAt'
const TOAST_MS = 60_000

// The page's side (App.vue): { stepsAfter(), flush(), idle(), reload() }. Without it (a
// page that is not the app) no run has the page loaded again.
let host = null
export const registerReloadHost = (next) => (host = next)

let leaving = false
/** The page is being loaded again for the GPU, with everything saved. */
export const reloadingForGpu = () => leaving

function read(key) {
  try {
    return JSON.parse(globalThis.sessionStorage.getItem(key))
  } catch {
    return null
  }
}

// → whether it is kept.
function write(key, value) {
  try {
    if (value == null) globalThis.sessionStorage.removeItem(key)
    else globalThis.sessionStorage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

/** Whether a run with `journal` may have the page loaded again. */
export function mayReload(journal, now = Date.now()) {
  if (!host || !journal || journal.reload) return false
  const last = read(LAST_KEY)
  return !(last != null && now - last < RELOAD_GAP_MS) && write(LAST_KEY, last)
}

const stageName = (stage) => msg('stoppedRun.stage', { stage })

/**
 * Save what the run has, and load the page again. `save(journal)` writes the journal of
 * the run, which has stopped; the run is named in it as loaded again, with the steps of
 * the workflow that will not run. A save that fails stops the reload.
 * → false where the page is not loaded again; never settles where it is.
 */
export async function reloadForGpu({ projectId, journal, save, log, now = Date.now }) {
  if (!mayReload(journal, now())) return false
  journal.reload = { at: new Date(now()).toISOString(), notRun: host.stepsAfter() }
  try {
    await save(journal)
    // A question on the screen is the user's to answer first; then every write is waited
    // for, and one that failed throws.
    await host.idle()
    await host.flush()
  } catch (error) {
    delete journal.reload
    log(
      `The page is not loaded again after the GPU failure, as the project could not be saved (${error?.message ?? error})`,
      'error',
    )
    return false
  }
  if (!write(INTENT_KEY, { projectId, stage: journal.stage }) || !write(LAST_KEY, now())) return false
  log(`The GPU device was lost twice: loading the page again to go on with the ${journal.stage} run`, 'warn')
  leaving = true
  host.reload()
  // Nothing of the run may follow: the page is on its way out.
  return new Promise(() => {})
}

/** The project the page was loaded again for, or null. */
export const reloadedProject = () => read(INTENT_KEY)?.projectId ?? null

/**
 * The run to go on with in `projectId`, which has opened: → its stage, or null. Asked
 * once: whatever project opens first after a reload ends the intent.
 */
export function takeReload(projectId) {
  const intent = read(INTENT_KEY)
  write(INTENT_KEY, null)
  return intent?.projectId === projectId ? intent.stage : null
}

/**
 * After a reload: the run goes on, and these steps of the workflow did not run. `gpu`:
 * whether the browser gives one again. Chrome refuses a page two lost devices for two
 * minutes, over a reload by the page too; a reload by the user lifts it.
 */
export function sayReloaded(journal, log, { gpu = true } = {}) {
  const notRun = (journal.reload?.notRun ?? []).map((type) => msg(`workflowBuilder.block.${type}`))
  const text = msg('gpuReload.continues', {
    stage: stageName(journal.stage),
    workflow: notRun.length ? 'yes' : 'no',
    steps: notRun,
    gpu: gpu ? 'yes' : 'no',
  })
  log(render(text), 'warn')
  showToast(msg('gpuReload.title'), { detail: text, kind: 'info', ms: TOAST_MS })
}

/** A run that goes on on the processor after a second lost device. */
export function sayMovedToCpu(stage, log) {
  log(`The GPU device was lost twice: the ${stage} run goes on on the processor, which takes longer`, 'warn')
  showToast(msg('gpuReload.toCpuTitle', { stage: stageName(stage) }), {
    detail: msg('gpuReload.toCpu', { depth: stage === 'depth' ? 'yes' : 'no' }),
    kind: 'info',
    ms: TOAST_MS,
  })
}
