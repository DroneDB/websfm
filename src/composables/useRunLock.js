import { computed, ref } from 'vue'
import { RUN_SAFE_IDS } from '../core/help/ribbonTabs.js'
import { msg } from '../core/i18n/msg.js'
import { dialogRunTitle, holdDialogRun } from './useDialogBusy.js'
import { t, tx } from './useI18n.js'
import { showToast } from './useToasts.js'

// The run lock. The progress card is not modal, so while a run goes the window stays usable
// for looking and reading, and every edit that can still be reached asks here first: the
// sidebar's actions, the viewers' menus and keys, the Quality Report's buttons. (The ribbon
// and the console's command line grey out instead.) A new way to change the project
// outside a dialog needs the same check.

// A step is running, and its title. Written by usePipeline alone; off as soon as the step
// is done, a moment before its card goes.
export const stepRunning = ref(false)
// A workflow goes on: its next stage starts by itself, so the moment between two of them is
// part of the run. Off while it waits for the user. Written by useWorkflowWiring alone.
export const workflowGoesOn = ref(false)
// A workflow is under way, also while it waits for the user. Written by useWorkflowWiring alone.
export const workflowUnderWay = ref(false)
export const runLocked = computed(() => stepRunning.value || workflowGoesOn.value)
export const runLockTitle = ref('')

function sayWait(title) {
  showToast(t('progress.waitEdit', { title: tx(title) }), { detail: t('progress.waitEditDetail'), kind: 'info' })
  return true
}

const WORKFLOW = msg('workflowBuilder.palette.workflow')

/** → true, and a word to the user, when an edit must wait for the running step. */
export function waitsForRun() {
  return runLocked.value && sayWait(runLockTitle.value || WORKFLOW)
}

/**
 * Run `body` with every run shut out, for work on files that a run reads or writes: none
 * can start until it ends (useDialogBusy.js), and it does not start while one runs or a
 * workflow waits for the user (its next steps may read those files), which the user is told. `title` (a msg) names it to a run that is refused. The lock is taken
 * at once, before anything is awaited. → body's result, or undefined when refused.
 */
export async function withoutRuns(title, body) {
  if (waitsForRun()) return undefined
  const held = dialogRunTitle.value ?? (workflowUnderWay.value ? WORKFLOW : null)
  if (held && sayWait(held)) return undefined
  const release = holdDialogRun(title)
  try {
    return await body()
  } finally {
    release()
  }
}

/** `fn`, but during a run it says to wait instead. */
export const afterRun =
  (fn) =>
  (...args) =>
    waitsForRun() ? undefined : fn(...args)

/** waitsForRun for a ribbon command given elsewhere: those that only show or read pass. */
export const commandWaitsForRun = (id) => !RUN_SAFE_IDS.has(id) && waitsForRun()
