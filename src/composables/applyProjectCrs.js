// The one way to put the open project in another coordinate system: a store that keeps
// something in that system is moved with it, here, or it stays behind in the old one.
import { useFootprintsStore } from '../stores/useFootprintsStore.js'
import { useGcpsStore } from '../stores/useGcpsStore.js'
import { usePosesStore } from '../stores/usePosesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'

/** `crs` is registered already (core/crs.js ensureProjection). */
export async function applyProjectCrs(crs) {
  const projects = useProjectsStore()
  await projects.setProjectCrs(projects.currentProjectId, crs, async (from, to) => {
    await useGcpsStore().reprojectGcps(from, to)
    await useFootprintsStore().reprojectFootprints(from, to)
    await usePosesStore().reprojectPoses(from, to)
  })
}
