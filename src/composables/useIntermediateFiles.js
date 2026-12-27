import { watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import * as opfs from '../utils/opfs.js'
import { mapConcurrent } from '../utils/concurrency.js'
import { canMakeDescriptorsAgain, completesWorkflow, intermediateFiles } from '../core/intermediates.js'
import { pluralize } from '../core/textFormat.js'
import { confirmDialog } from './useConfirmations.js'
import { waitsForRun } from './useRunLock.js'
import { showToast } from './useToasts.js'
import { useUiSettings } from './useUiSettings.js'
import { useLog } from './useLog.js'
import { t, fmtBytes } from './useI18n.js'

// Deleting a project's intermediate files (core/intermediates.js): asked for by the
// command and by Project Settings, offered or done after a complete workflow. Nothing
// goes without a click unless the setting says so.
export function useIntermediateFiles() {
  const projects = useProjectsStore()
  const { images } = storeToRefs(useImagesStore())
  const recon = useReconstructionStore()
  const { deleteIntermediates } = useUiSettings()
  const { log } = useLog()

  // What a deletion would take of `files` ([{ relPath, bytes }] of the open project).
  const select = (files) =>
    intermediateFiles(files, new Set(images.value.filter(canMakeDescriptorsAgain).map((img) => img.uuid)))

  async function measure(projectId) {
    const files = []
    if (projectId && projects.isPersisting)
      for await (const { relPath, file } of opfs.walkProjectFiles(projectId)) files.push({ relPath, bytes: file.size })
    return select(files)
  }

  async function remove(projectId, found) {
    if (found.depthBytes) {
      await recon.deleteDepthMaps()
      // A stopped depth run would continue from maps that are gone.
      await opfs.deleteRunJournal(projectId, 'depth')
    }
    await mapConcurrent(found.descriptorPhotos, 8, (uuid) => opfs.deleteDescriptors(projectId, uuid))
    const gone = new Set(found.descriptorPhotos)
    for (const img of images.value) if (gone.has(img.uuid)) img.descriptors = null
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

  // Ask, then delete. → true when something was deleted.
  async function ask(projectId, found) {
    const yes = await confirmDialog({
      title: t('intermediates.title'),
      message: question(found),
      confirmLabel: t('intermediates.confirm'),
      cancelLabel: t('intermediates.keep'),
      danger: true,
    })
    // The project was switched, or a run started, while the question stood open.
    if (!yes || projects.currentProjectId !== projectId || waitsForRun()) return false
    await remove(projectId, found)
    return true
  }

  // The command (ribbon, console, Project Settings).
  async function requestDeletion() {
    if (waitsForRun()) return false
    const projectId = projects.currentProjectId
    const found = await measure(projectId)
    if (!found.bytes) {
      log('There are no intermediate files to delete', 'info', 'Project')
      showToast(t('intermediates.none'), { kind: 'info' })
      return false
    }
    return ask(projectId, found)
  }

  // `run`: how a workflow ended (useWorkflowRunner's lastOutcome).
  async function afterWorkflow(run) {
    if (!completesWorkflow(run)) return false
    const projectId = projects.currentProjectId
    const found = await measure(projectId)
    if (!found.bytes || projects.currentProjectId !== projectId) return false
    if (!deleteIntermediates.value) return ask(projectId, found)
    await remove(projectId, found)
    return true
  }

  // App.vue: offer, or delete by the setting, when a workflow ends.
  const watchWorkflows = (lastOutcome) =>
    watch(lastOutcome, (run) =>
      afterWorkflow(run).catch((err) =>
        log(`Deleting the intermediate files failed: ${err?.message ?? err}`, 'error', 'Project'),
      ),
    )

  return { select, requestDeletion, afterWorkflow, watchWorkflows }
}
