// What every request to the Registry shares: reading an answer, comparing a file with the
// hash of its entry, the two refusals that only mean "not now" (too many requests, a task
// holds the dataset), and waiting out a connection or a server that is away.

import { BUSY_LIMIT_MS, BUSY_WAIT_MS, DEFAULT_RETRY_AFTER_MS } from '../../core/dronedb/protocol.js'
import { DroneDbError, abortError, cancelledError, isAbort } from './errors.js'

/** setTimeout as a promise that an abort signal ends. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const done = () => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }
    const timer = setTimeout(done, ms)
    const stop = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

/** The body of a refusal and the text it gives (ProblemDetails or plain text). Reads a clone. */
export async function readProblem(response) {
  let text = ''
  try {
    text = await response.clone().text()
  } catch {
    // A body cut off says nothing; the status still does.
  }
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    // Not JSON: a proxy's page, or plain text.
  }
  const plain = response.headers.get('Content-Type')?.includes('text/plain') ? text : ''
  const message = [body?.detail, body?.error, body?.message, body?.title, plain].find(
    (v) => typeof v === 'string' && v.trim(),
  )
  return { body, message: message?.trim() || `The server answered ${response.status}` }
}

/** `Retry-After` in milliseconds (seconds or an HTTP date), or null. */
export function retryAfterMs(response, now = Date.now) {
  const value = response.headers.get('Retry-After')?.trim()
  if (!value) return null
  if (/^\d+$/.test(value)) return Number(value) * 1000
  const date = Date.parse(value)
  return Number.isNaN(date) ? null : Math.max(0, date - now())
}

/** What names this version of a file for a range request: a strong ETag, else Last-Modified. */
export function validatorOf(response) {
  const tag = response.headers.get('ETag')
  return tag && !tag.startsWith('W/') ? tag : response.headers.get('Last-Modified')
}

/** The `Content-Range` of an answer: its bytes (none in the answer to an unsatisfiable range) and the size. */
export function contentRange(response) {
  const match = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(response.headers.get('Content-Range') ?? '')
  if (!match) return null
  const [, start, end, total] = match
  return { start: start === undefined ? null : Number(start), end: Number(end ?? -1), total: Number(total) }
}

// WebCrypto has no streaming digest: a file is read whole to be hashed.
const HASH_CHECK_LIMIT = 256 * 1024 * 1024
const SHA256_HEX = /^[0-9a-f]{64}$/i

/** Whether an entry with this hash can be compared with a file of `size` bytes. */
export const canCheckHash = (hash, size) => SHA256_HEX.test(hash ?? '') && size <= HASH_CHECK_LIMIT

/** Whether the bytes of a blob are those of the dataset entry with this hash. */
export async function hasHash(blob, hash) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return hex === hash.toLowerCase()
}

const KINDS = { 401: 'unauthorized', 403: 'forbidden', 404: 'notFound' }

export async function errorFromResponse(response) {
  const { message } = await readProblem(response)
  return new DroneDbError(KINDS[response.status] ?? 'http', message, { status: response.status })
}

const RETRY_WINDOW_MS = 10 * 60 * 1000
const FIRST_RETRY_MS = 2000
const LONGEST_RETRY_MS = 60 * 1000
const PASSING_STATUSES = new Set([408, 500, 502, 503, 504])
// The failures that sending again can change.
const PASSING_KINDS = new Set(['network', 'unavailable', 'inProgress'])
// A 500 that comes back the same is a fault of the server, not a moment to wait out.
const MOST_SERVER_ERRORS = 3

/** The error of an answer that says the server is away for now, or null for any other. */
export async function unavailableError(response, now = Date.now) {
  if (!PASSING_STATUSES.has(response.status)) return null
  const { body, message } = await readProblem(response)
  if (body?.noRetry === true) return null
  const retryAfter = retryAfterMs(response, now)
  return new DroneDbError('unavailable', message, { status: response.status, retryable: true, retryAfter })
}

/**
 * Runs `attempt` until it succeeds. A lost connection and a server that is away are
 * waited out for some minutes, with growing waits; any other failure is thrown at once,
 * and a cancel ends a wait.
 * @param {() => Promise<any>} attempt throws a DroneDbError
 * @param {object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {(error: any) => unknown} [options.onFailure] awaited after each failure; what
 *   it throws ends the attempts
 * @param {() => void} [options.onWait] a wait starts
 */
export async function waitOut(attempt, { signal, sleep: pause = sleep, now = Date.now, onFailure, onWait } = {}) {
  const deadline = now() + RETRY_WINDOW_MS
  let serverErrors = 0
  for (let retry = 0; ; retry++) {
    let failure
    try {
      return await attempt()
    } catch (error) {
      failure = error
    }
    await onFailure?.(failure)
    if (failure.status === 500) serverErrors++
    if (!PASSING_KINDS.has(failure.kind) || serverErrors >= MOST_SERVER_ERRORS || now() >= deadline) throw failure
    onWait?.()
    try {
      await pause(failure.retryAfter ?? Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** retry), signal)
    } catch (cause) {
      throw cancelledError(cause)
    }
  }
}

/** The JSON of a successful answer; a refusal or a cut body throws a DroneDbError. */
export async function jsonOf(response) {
  if (!response.ok) throw await errorFromResponse(response)
  try {
    return await response.json()
  } catch (cause) {
    throw new DroneDbError('network', 'The answer of the server was cut off', { cause, retryable: true })
  }
}

/**
 * `api(url, init, options)`: `fetch` (the session's authorizedFetch) that waits out a 429
 * and a busy dataset, and names a request that got no answer. `options.signal` ends the
 * waits when `init` has no signal (a request that must not be cut); `options.wait: false`
 * sends once and returns what came.
 */
export function createApi({ fetch, sleep: pause = sleep, now = Date.now }) {
  return async function api(url, init = {}, { wait = true, signal = init.signal } = {}) {
    let busySince = null
    for (;;) {
      let response
      try {
        response = await fetch(url, init, { wait, signal })
      } catch (cause) {
        if (isAbort(cause) || cause instanceof DroneDbError) throw cause
        throw new DroneDbError('network', 'No answer from the server', { cause, retryable: true })
      }
      if (!wait) return response
      if (response.status === 429) {
        await pause(retryAfterMs(response, now) ?? DEFAULT_RETRY_AFTER_MS, signal)
        continue
      }
      if (response.status === 409) {
        const { body, message } = await readProblem(response)
        if (body?.datasetBusy) {
          busySince ??= now()
          if (now() - busySince >= BUSY_LIMIT_MS)
            throw new DroneDbError('busy', message, { status: 409, retryable: true })
          await pause(BUSY_WAIT_MS, signal)
          continue
        }
      }
      return response
    }
  }
}
