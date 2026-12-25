// The page's one connection to DroneDB (Hub build): the session of the Hub, the request
// function and the uploader every DroneDB action shares, and the dataset link of the
// open project.
import { computed, effectScope, ref } from 'vue'
import { HUB_BUILD } from '../../core/buildFlags.js'
import { DEFAULT_RETRY_AFTER_MS } from '../../core/dronedb/protocol.js'
import { createDatasetClient } from '../../utils/dronedb/dataset.js'
import { createApi, retryAfterMs } from '../../utils/dronedb/http.js'
import { createSession } from '../../utils/dronedb/session.js'
import { createUploader } from '../../utils/dronedb/uploads.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'

/**
 * @param {{ active?: boolean, session?: ReturnType<typeof createSession> | null }} [options]
 */
export function createDroneDb({ active = HUB_BUILD, session = active ? createSession() : null } = {}) {
  /** 'ok' | 'expired' | 'signedOut' | 'otherUser' */
  const sessionState = ref('ok')
  /** The signed-in user the page works for, or null while there is none. */
  const userId = ref(null)
  /** The server asked for a pause (429); the request waits and is sent again. */
  const throttled = ref(false)
  let throttleTimer = null

  async function request(url, init, options) {
    const response = await session.authorizedFetch(url, init, options)
    if (response.status === 429) {
      throttled.value = true
      clearTimeout(throttleTimer)
      throttleTimer = setTimeout(() => (throttled.value = false), retryAfterMs(response) ?? DEFAULT_RETRY_AFTER_MS)
    }
    return response
  }
  const api = session ? createApi({ fetch: request }) : null
  const uploader = api ? createUploader({ api }) : null

  function become(state) {
    sessionState.value = state
    userId.value = state === 'ok' ? session.userId : null
  }
  session?.on('expired', () => become('expired'))
  session?.on('user-changed', ({ userId: next }) => become(next ? 'otherUser' : 'signedOut'))
  session?.on('resumed', () => become('ok'))

  // Detached: the first caller may be a component, and these must outlive it.
  const { link, limits } = effectScope(true).run(() => {
    const link = computed(() => (active ? (useProjectsStore().currentProject?.dataset ?? null) : null))
    return { link, limits: computed(() => link.value?.limits ?? null) }
  })

  return {
    active: ref(active),
    session,
    api,
    uploader,
    userId,
    sessionState,
    throttled,
    link,
    limits,
    /** A client of the open project's dataset, or null when it has none. */
    datasetClient() {
      const at = link.value
      return at && api ? createDatasetClient({ api, org: at.org, ds: at.ds }) : null
    },
    /** Watch the session and keep it renewed. */
    start() {
      session.start()
      become(sessionState.value)
    },
  }
}

let instance = null

export function useDroneDb() {
  instance ??= createDroneDb()
  return instance
}
