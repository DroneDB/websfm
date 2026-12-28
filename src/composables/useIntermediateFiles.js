import { watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import * as opfs from '../utils/opfs.js'
import { mapConcurrent } from '../utils/concurrency.js'
import { flushPersistence } from '../utils/persistence.js'
import { canMakeDescriptorsAgain, completesWorkflow, filesInBoth, intermediateFiles } from '../core/intermediates.js'
import { featureStem } from '../core/features/featureFiles.js'
import { pluralize } from '../core/textFormat.js'
import { msg } from '../core/i18n/msg.js'
import { cancelPendingConfirm, confirmDialog } from './useConfirmations.js'
import { dialogRunTitle } from './useDialogBusy.js'
import { runLocked, withoutRuns } from './useRunLock.js'
import { showToast } from './useToasts.js'
import { useUiSettings } from './useUiSettings.js'
import { useLog } from './useLog.js'
import { t, fmtBytes } from './useI18n.js'

const TITLE = msg('intermediates.running')

// Deleting a project's intermediate files (core/intermediates.js): asked for by the
// command and by Project Settings, offered or done after a complete workflow. Nothing
// goes without a click unless the setting says so.
export function useIntermediateFiles() {
  const projects = useProjectsStore()
  const imagesStore = useImagesStore()
  const { images } = storeToRefs(imagesStore)
  const recon = useReconstructionStore()
  const { deleteIntermediates } = useUiSettings()
  const { log } = useLog()

  // What a deletion would take of `files` ([{ relPath, bytes }] of the open project).
  const select = (files) =>
    intermediateFiles(files, new Set(images.value.filter(canMakeDescriptorsAgain).map(featureStem)))

  // The open project's files, as they are now.
  async function listFiles(projectId) {
    const files = []
    if (projectId && projects.isPersisting) {
      // A photo that cannot be read any more is marked so here, and keeps its descriptors.
      await imagesStore.probeImageSources()
      for await (const { relPath, file } of opfs.walkProjectFiles(projectId))
        files.push({ relPath, bytes: file.size, modified: file.lastModified })
    }
    return files
  }

  async function remove(projectId, found) {
    if (found.depthBytes) await recon.deleteDepthMaps()
    await mapConcurrent(found.descriptorPhotos, 8, (stem) => opfs.deleteDescriptors(projectId, stem))
    const gone = new Set(found.descriptorPhotos)
    for (const img of images.value) if (gone.has(featureStem(img))) img.descriptors = null
    const photos = found.descriptorPhotos.length
    const what = [
      found.depthMaps && pluralize(found.depthMaps, 'depth map'),
      photos && `the descriptors of ${pluralize(photos, 'photo')}`,
    ]
      .filter(Boolean)
      .join(' and ')
    log(
      `Deleted the intermediate files, ${fmtBytes(found.bytes)} freed: ${what || 'unfinished depth maps'}. ` +
        'Every result stays',
      'success',
      'Project',
    )
    showToast(t('intermediates.done', { size: fmtBytes(found.bytes) }))
  }

  // What the deletion frees, and what then has to be calculated again.
  function question(found) {
    return [
      t('intermediates.frees', { size: fmtBytes(found.bytes) }),
      found.depthBytes ? t('intermediates.depthAgain', { n: found.depthMaps }) : '',
      found.descriptorPhotos.length ? t('intermediates.descriptorsAgain', { n: found.descriptorPhotos.length }) : '',
      found.keptDescriptorPhotos ? t('intermediates.descriptorsKept', { n: found.keptDescriptorPhotos }) : '',
      t('intermediates.stays'),
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  const ask = (found) =>
    confirmDialog({
      title: t('intermediates.title'),
      message: question(found),
      confirmLabel: t('intermediates.confirm'),
      cancelLabel: t('intermediates.keep'),
      danger: true,
    })

  function nothing() {
    log('There are no intermediate files to delete', 'info', 'Project')
    showToast(t('intermediates.none'), { kind: 'info' })
    return false
  }

  // What was made from the files is on disk before they go: a DEM or an orthophoto is still
  // being written when its step ends. → false when something could not be saved: Retry may
  // not help, and the files are then all there is to make it from.
  async function resultsSaved() {
    try {
      await flushPersistence()
      return true
    } catch (err) {
      log(`The intermediate files stay: ${err?.message ?? err}`, 'warn', 'Project')
      return false
    }
  }

  // The command (ribbon, console, Project Settings): no run starts from the measuring to
  // the last file. → true when something was deleted.
  const requestDeletion = () =>
    withoutRuns(TITLE, async () => {
      const projectId = projects.currentProjectId
      // Where a save failed the command still runs: space may be what it lacks.
      await flushPersistence().catch(() => {})
      const found = select(await listFiles(projectId))
      if (!found.bytes) return nothing()
      if (!(await ask(found))) return false
      await remove(projectId, found)
      return true
    })

  // The offer after a workflow may stand for hours with nobody there, so it shuts no run
  // out: a run that starts (or another project) withdraws it, as what it says is then no
  // longer true. A yes covers the files it was asked about: they are measured again once
  // no run can start, and one written since stays.
  async function offer() {
    const projectId = projects.currentProjectId
    let asking = false,
      withdrawn = false
    const unwatch = watch(
      () => [runLocked.value, dialogRunTitle.value, projects.currentProjectId],
      () => {
        withdrawn = true
        if (asking) cancelPendingConfirm()
      },
      { flush: 'sync' },
    )
    let asked, yes
    try {
      if (!(await resultsSaved()) || withdrawn) return
      asked = await listFiles(projectId)
      const found = select(asked)
      if (withdrawn || !found.bytes) return
      asking = true
      yes = await ask(found)
    } finally {
      unwatch()
    }
    if (!yes || withdrawn) return
    await withoutRuns(TITLE, async () => {
      const found = select(filesInBoth(asked, await listFiles(projectId)))
      if (found.bytes) await remove(projectId, found)
      else nothing()
    })
  }

  const logged = (work) =>
    work.catch((err) => log(`Deleting the intermediate files failed: ${err?.message ?? err}`, 'error', 'Project'))

  // A workflow's end (useWorkflowRunner's afterRun, `run` its lastOutcome). By the setting
  // the deletion is the workflow's last part: the runner waits for it, and whoever waits
  // for the workflow starts the next one after it. The offer is not waited for.
  async function afterWorkflow(run) {
    if (!completesWorkflow(run)) return
    if (!deleteIntermediates.value) return void logged(offer())
    await logged(
      withoutRuns(TITLE, async () => {
        const projectId = projects.currentProjectId
        if (!(await resultsSaved())) return
        const found = select(await listFiles(projectId))
        if (found.bytes) await remove(projectId, found)
      }),
    )
  }

  return { select, requestDeletion, offer, afterWorkflow }
}
