// Keeps the open project's revision marker current, so that "changed since it was saved"
// is known when the tab is closed. The marker is worked out after writes have landed.
import { watch } from 'vue'
import { noteRevision } from '../../core/dronedb/projectState.js'
import { pendingPersistence } from '../../utils/persistence.js'
import { projectRevision } from '../../utils/projectFile.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'

// Writes come in bursts (a run, an edit and its log line): one look after each.
const SETTLE_MS = 300

/**
 * @param {{ busy: () => boolean, onError?: (message: string) => void }} options `busy`: a
 *   run, an import or a project switch is under way, whose writes are not settled yet
 */
export function useRevisionTracking({ busy, onError = () => {} }) {
  const projects = useProjectsStore()
  let timer = null
  // The marker of the open project is ahead of the one in the project list's file.
  let unwritten = false

  async function refresh() {
    const id = projects.currentProjectId
    if (busy() || pendingPersistence.value > 0 || !projects.currentProject?.dataset) return
    try {
      // Signed out, the project stays open and a run may go on in it, so what changes has
      // to count when the tab is closed. Only here: the list is written for its owner.
      if (!projects.visibleProjects.some((p) => p.id === id)) {
        const now = await projectRevision(id)
        const entry = projects.currentProject
        if (entry?.id === id && noteRevision(entry, now)) unwritten = true
        return
      }
      await projects.refreshRevision(id)
      if (unwritten) await projects.saveIndex()
      unwritten = false
    } catch (error) {
      onError(error?.message ?? String(error))
    }
  }

  watch(
    () => [projects.currentProjectId, pendingPersistence.value, busy(), projects.visibleProjects.length],
    () => {
      clearTimeout(timer)
      timer = setTimeout(refresh, SETTLE_MS)
    },
  )
}
