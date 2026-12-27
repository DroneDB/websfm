// The question before a project is deleted, for the project list and for a project that
// cannot be opened.
import { confirmDialog } from './useConfirmations.js'
import { t } from './useI18n.js'
import { isFolderProject } from '../core/io/folderProject.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { hasUnsavedChanges } from '../utils/dronedb/launchRules.js'

export const datasetName = (project) => `${project.dataset.org}/${project.dataset.ds}`

// A folder project's files are on the user's own disk, so removing it here only
// forgets it — the wording has to say so, or "Delete" reads as a disk delete.
// → whether the user wants it.
export async function confirmProjectDeletion(project) {
  const folder = isFolderProject(project)
  return confirmDialog(
    project.dataset && !folder
      ? await datasetDeletion(project)
      : {
          title: t('projectPicker.confirm.title', { folder: folder ? 'yes' : 'no' }),
          message: t('projectPicker.confirm.message', { folder: folder ? 'yes' : 'no', name: project.name }),
          confirmLabel: t('projectPicker.confirm.ok', { folder: folder ? 'yes' : 'no' }),
        },
  )
}

// Deleting a project of a dataset loses only what the dataset does not have, so the
// question says which it is, from the project's files as they are now.
async function datasetDeletion(project) {
  const store = useProjectsStore()
  await store.refreshRevision(project.id).catch(() => {})
  const entry = store.visibleProjects.find((p) => p.id === project.id) ?? project
  const params = { name: entry.name, dataset: datasetName(entry) }
  return {
    title: t('dronedb.picker.deleteTitle'),
    message: t(hasUnsavedChanges(entry) ? 'dronedb.picker.deleteUnsaved' : 'dronedb.picker.deleteCopy', params),
    confirmLabel: t('dronedb.picker.delete'),
  }
}
