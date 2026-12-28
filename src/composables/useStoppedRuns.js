// A long run a dead tab did not finish (closed, crashed, killed by the browser for
// memory) leaves its journal in the project (core/runJournal.js). When the project
// opens, ask whether to continue it from where it stopped or to discard it.
//
// Injected: `runs` maps a journal's stage to { start(settings, { resume }) },
// e.g. depth → runComputeDepthMaps; `isBusy` refuses to start one over another run.
import { chooseDialog } from './useConfirmations.js'
import { useLog } from './useLog.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import * as opfs from '../utils/opfs.js'
import { journalSummary } from '../core/runJournal.js'
import { msg, render } from '../core/i18n/index.js'
import { t, tx } from './useI18n.js'
import { useComputeSettings } from './useComputeSettings.js'
import { sayReloaded, takeReload } from '../stores/gpuReload.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'

export function useStoppedRuns({ runs, isBusy = () => false }) {
  const { log } = useLog()
  const projects = useProjectsStore()
  const compute = useComputeSettings()

  // Today's memory budget and GPU choice, not the stopped run's (runJournal.js
  // RUN_ENV_KEYS): it may have stopped for want of memory.
  const resume = (run, journal) =>
    run.start(
      { ...journal.settings, useGpu: compute.useGpu.value, ...compute.memoryRuntime.value },
      { resume: journal },
    )

  async function offerStoppedRuns(projectId) {
    // The run the page was loaded again for goes on first, without a question.
    const reloaded = takeReload(projectId)
    let journals
    try {
      journals = await opfs.loadRunJournals(projectId)
    } catch {
      return
    }
    journals.sort((a, b) => Number(b.stage === reloaded) - Number(a.stage === reloaded))
    for (const journal of journals) {
      const run = runs[journal.stage]
      if (!run || projects.currentProjectId !== projectId || isBusy()) continue
      if (journal.stage === reloaded && journal.reload) {
        const gpu = !compute.useGpu.value || !!(await requestGpuAdapter())
        sayReloaded(journal, (text, level) => log(text, level, 'Project'), { gpu })
        await resume(run, journal)
        continue
      }
      const what = journalSummary(journal, journal.stage)
      // The log stays English; the prompt is in the UI language.
      const label = render(msg('stoppedRun.stage', { stage: journal.stage }))
      log(`Stopped run found: ${render(what)}`, 'warn', 'Project')
      const answer = await chooseDialog({
        title: t('stoppedRun.title'),
        message: t('stoppedRun.message', { what: tx(what) }),
        confirmLabel: t('stoppedRun.continue'),
        altLabel: t('stoppedRun.discard'),
        danger: false,
      })
      if (projects.currentProjectId !== projectId) return
      if (answer === 'confirm') {
        if (isBusy()) {
          log(`${label}: not continued — another run is in progress`, 'warn', 'Project')
          continue
        }
        await resume(run, journal)
      } else if (answer === 'alt') {
        await opfs.deleteRunJournal(projectId, journal.stage)
        log(`${label}: the stopped run was discarded`, 'info', 'Project')
      }
      // Cancel: ask again next time the project opens.
    }
  }

  return { offerStoppedRuns }
}
