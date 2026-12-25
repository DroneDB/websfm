// The Hub's session, used from WebSfM's tab on the same origin. The Hub keeps the token in
// localStorage and in a cookie; this reads the same keys, renews the token before it ends
// (only an open Hub tab does otherwise), and stops requests rather than send them without
// a session or for another user. Nothing here writes a token anywhere but where the Hub
// keeps it, and nothing logs one.

import { refreshUrl } from '../../core/dronedb/urls.js'
import { tokenClaims } from '../../core/dronedb/token.js'
import { prefGet, prefSet } from '../localPrefs.js'
import { createEmitter } from './emitter.js'
import { DroneDbError, abortError } from './errors.js'

const REFRESH_EVERY_MS = 60 * 60 * 1000
const REFRESH_AGAIN_MS = 60 * 1000
const SHORTEST_WAIT_MS = 5 * 1000
const REFRESH_LOCK = 'websfm:hub-session-refresh'

function watchStorageOfOtherTabs(listener) {
  const target = globalThis.window
  if (!target?.addEventListener) return () => {}
  target.addEventListener('storage', listener)
  return () => target.removeEventListener('storage', listener)
}

/** A 401, or the 403 of a session the server ended (a disabled account). */
async function refusesSession(response) {
  if (response.status === 401) return true
  if (response.status !== 403) return false
  try {
    return (await response.clone().json())?.sessionEnded === true
  } catch {
    return false
  }
}

/**
 * The session of one user. Events: `expired` (the token is past its end or the server
 * refused it), `user-changed` ({ userId }, null when signed out), `resumed` (requests go
 * on again). While not usable, `authorizedFetch` waits for another tab to sign in, or for
 * `continue()`.
 *
 * @param {object} [options]
 * @param {string | null} [options.userId] the user the page is bound to; by default the
 *   first one seen
 */
export function createSession({
  userId = null,
  origin = globalThis.location?.origin,
  fetch = (...args) => globalThis.fetch(...args),
  storage = { get: prefGet, set: prefSet },
  setCookie = (cookie) => {
    globalThis.document.cookie = cookie
  },
  locks = globalThis.navigator?.locks,
  watchStorage = watchStorageOfOtherTabs,
} = {}) {
  const names = {
    token: `${origin}_jwt_token`,
    expires: `${origin}_jwt_token_expires`,
    user: `${origin}_username`,
  }
  const events = createEmitter()
  const waiters = new Set()
  let boundUserId = userId
  let state = 'ok'
  let refused = null
  let timer = null
  let unwatch = null
  let refreshing = null
  let stopped = false

  // The claims travel inside the token, so a token and its expiry cannot be read torn
  // while another tab is writing them one by one.
  function stored() {
    const token = storage.get(names.token)
    const claims = token ? tokenClaims(token) : null
    if (!claims) return null
    const expiresAt = claims.expiresAt ?? Number(storage.get(names.expires)) * 1000
    return { token, userId: claims.userId, expiresAt }
  }

  /** Where the session stands now, told to the listeners when it changed; the token when usable. */
  function evaluate() {
    const current = stored()
    boundUserId ??= current?.userId ?? null
    let next = 'ok'
    if (!current || current.userId !== boundUserId) next = `user-changed:${current?.userId ?? ''}`
    else if (current.token === refused || !(current.expiresAt > Date.now())) next = 'expired'

    if (next !== state) {
      state = next
      if (next === 'ok') {
        for (const waiter of [...waiters]) waiter.resolve()
        events.emit('resumed')
      } else if (next === 'expired') events.emit('expired')
      else events.emit('user-changed', { userId: current?.userId ?? null })
    }
    return next === 'ok' ? current : null
  }

  function waitUntilUsable(signal) {
    return new Promise((resolve, reject) => {
      if (stopped) return reject(closed())
      if (signal?.aborted) return reject(abortError())
      // A listener of the event that announced the pause may have ended it already.
      if (state === 'ok') return resolve()
      const settle = (done, value) => {
        waiters.delete(waiter)
        signal?.removeEventListener('abort', abort)
        done(value)
      }
      const waiter = { resolve: () => settle(resolve), reject: (error) => settle(reject, error) }
      const abort = () => settle(reject, abortError())
      signal?.addEventListener('abort', abort, { once: true })
      waiters.add(waiter)
    })
  }

  const closed = () => new DroneDbError('unauthorized', 'The session was closed')

  /**
   * `fetch` with the Bearer header of the current token. A refusal of the session, or no
   * usable session, holds the request until there is one again; `wait: false` gives up
   * instead. `signal` (by default the one of `init`) ends the wait.
   */
  async function authorizedFetch(url, init = {}, { wait = true, signal = init.signal } = {}) {
    for (;;) {
      if (stopped) throw closed()
      if (signal?.aborted) throw abortError()
      const current = evaluate()
      if (!current) {
        if (!wait) throw new DroneDbError('unauthorized', 'No session to send the request with')
        await waitUntilUsable(signal)
        continue
      }
      const headers = new Headers(init.headers)
      headers.set('Authorization', `Bearer ${current.token}`)
      const response = await fetch(url, { ...init, headers })
      if (!(await refusesSession(response))) return response
      // Another tab renewed the token while this request was out: try that one.
      if (stored()?.token !== current.token) continue
      refused = current.token
      evaluate()
      if (!wait) return response
    }
  }

  function write({ username, token, expires }) {
    if (username) storage.set(names.user, username)
    storage.set(names.token, token)
    storage.set(names.expires, expires)
    const secure = origin.startsWith('https:') ? ';Secure' : ''
    setCookie(`jwtToken=${token};expires=${new Date(expires * 1000).toUTCString()};path=/;SameSite=Strict${secure}`)
  }

  // The answer belongs to the session that asked. One that signed out, or became another
  // user's, must not be signed in again; a token another tab stored meanwhile stands.
  async function renew() {
    const sent = evaluate()
    if (!sent) return false
    const moved = () => stored()?.token !== sent.token
    const response = await fetch(refreshUrl(), { method: 'POST', headers: { Authorization: `Bearer ${sent.token}` } })
    const refusal = await refusesSession(response)
    const body = response.ok ? await response.json() : null
    // Looked at after the last await, so nothing can sign out between the check and the write.
    if (stopped || moved()) return false
    if (refusal) {
      refused = sent.token
      evaluate()
      return false
    }
    if (!response.ok) throw new DroneDbError('http', 'The session could not be renewed', { status: response.status })
    if (tokenClaims(body?.token ?? '')?.userId !== sent.userId) return false
    write(body)
    evaluate()
    return true
  }

  /** Renews the token now, unless another tab is doing it. → whether this one did. */
  function refresh() {
    refreshing ??= Promise.resolve(
      locks?.request ? locks.request(REFRESH_LOCK, { ifAvailable: true }, (lock) => (lock ? renew() : false)) : renew(),
    ).finally(() => {
      refreshing = null
    })
    return refreshing
  }

  // Half of what is left, so a failed try has time for another before the end.
  function schedule(failed = false) {
    clearTimeout(timer)
    timer = null
    if (stopped) return
    const current = evaluate()
    if (!current || stopped) return
    const left = current.expiresAt - Date.now()
    const usual = failed ? REFRESH_AGAIN_MS : REFRESH_EVERY_MS
    const delay = Math.min(left, usual, Math.max(SHORTEST_WAIT_MS, left / 2))
    timer = setTimeout(async () => {
      let failedNow = false
      try {
        await refresh()
      } catch {
        failedNow = true
      }
      schedule(failedNow)
    }, delay)
  }

  function onStorage(event) {
    if (event.key === null || Object.values(names).includes(event.key)) schedule()
  }

  return {
    on: events.on,
    authorizedFetch,
    refresh,
    /** Watches the other tabs and keeps the token renewed. */
    start() {
      unwatch ??= watchStorage(onStorage)
      schedule()
    },
    /** Ends the refreshing and fails every waiting request. */
    stop() {
      stopped = true
      clearTimeout(timer)
      unwatch?.()
      unwatch = null
      for (const waiter of [...waiters]) waiter.reject(closed())
    },
    /** Tries again after the user signed in. → whether requests go on. */
    continue() {
      refused = null
      if (unwatch) schedule()
      return evaluate() !== null
    },
    /** The signed-in user now, or null. */
    get userId() {
      const current = stored()
      return current && current.expiresAt > Date.now() ? current.userId : null
    },
    get boundUserId() {
      return boundUserId
    },
    get paused() {
      return state !== 'ok'
    },
  }
}
