// Keeps the open project's revision marker current, so that "changed since it was saved"
// is known when the tab is closed. The marker is worked out after writes have landed.
import { watch } from 'vue'
import { pendingPersistence } from '../../utils/persistence.js'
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

  async function refresh() {
    const id = projects.currentProjectId
    if (busy() || pendingPersistence.value > 0 || !projects.currentProject?.dataset) return
    // Signed out, the project is not the user's to write about.
    if (!projects.visibleProjects.some((p) => p.id === id)) return
    try {
      await projects.refreshRevision(id)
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
