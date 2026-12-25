// The page's one connection to DroneDB: the session of the Hub, the request function and
// the uploader, and the dataset link of the open project.
import { computed, ref } from 'vue'
import { HUB_BUILD } from '../../core/buildFlags.js'
import { createDatasetClient } from '../../utils/dronedb/dataset.js'
import { createApi } from '../../utils/dronedb/http.js'
import { createSession } from '../../utils/dronedb/session.js'
import { createUploader } from '../../utils/dronedb/uploads.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'

let instance = null

export function useDroneDb() {
  if (instance) return instance
  const session = createSession()
  const api = createApi({ fetch: session.authorizedFetch })
  const projects = useProjectsStore()
  const link = computed(() => projects.currentProject?.dataset ?? null)
  instance = {
    active: ref(HUB_BUILD),
    session,
    api,
    uploader: createUploader({ api }),
    userId: ref(session.userId),
    link,
    limits: computed(() => link.value?.limits ?? null),
    datasetClient() {
      const at = link.value
      return at ? createDatasetClient({ api, org: at.org, ds: at.ds }) : null
    },
  }
  return instance
}
