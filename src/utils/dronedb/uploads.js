// Uploads to a dataset: one request for a small file, chunks above, and always chunks for a
// project file or a save that names the version it replaces. In a chunked upload the commit
// is the last call, so nothing in the dataset changes before it.
//
// An upload that fails can be run again while its error says `retryable`: the server keeps
// the chunks it has and only the others are sent. Every other ending, and `discard()`,
// removes the chunks from the server, which would otherwise hold their room for days.

import { CHUNK_BYTES, SINGLE_REQUEST_LIMIT } from '../../core/dronedb/protocol.js'
import { baseName } from '../../core/dronedb/paths.js'
import { chunkSessionUrl, chunkUrl, commitUrl, uploadUrl } from '../../core/dronedb/urls.js'
import { DroneDbError, cancelledError, isAbort } from './errors.js'
import { jsonOf, readProblem, retryAfterMs, sleep } from './http.js'

const RETRY_WINDOW_MS = 10 * 60 * 1000
const FIRST_RETRY_MS = 2000
const LONGEST_RETRY_MS = 60 * 1000
const PASSING_STATUSES = new Set([408, 500, 502, 503, 504])
// The refusals that sending again can change.
const PASSING_KINDS = new Set(['network', 'unavailable', 'inProgress'])
// A 500 that comes back the same is a fault of the server, not a moment to wait out.
const MOST_SERVER_ERRORS = 3

// What a refused upload is, by its status and the members of its body.
async function refusalOf(response, now) {
  const { body, message } = await readProblem(response)
  const { status } = response
  const refusal = (kind, extra) => new DroneDbError(kind, message, { status, retryable: false, ...extra })
  if (status === 409) {
    if (body?.hashMismatch) return refusal('changed', { currentHash: body.currentHash ?? null })
    if (body?.conflictPath) return refusal('exists', { conflictPath: body.conflictPath })
    // The same upload is still running, or chunks are missing: the same request succeeds later.
    if (body?.noRetry === false) return refusal('inProgress', { retryable: true })
    return refusal('refused')
  }
  if (status === 413) return refusal('tooLarge')
  if (status === 507) return refusal('quota')
  if (status === 401) return refusal('unauthorized', { retryable: true })
  if (status === 403) return refusal('forbidden')
  if (status === 404) return refusal('notFound')
  if (PASSING_STATUSES.has(status) && body?.noRetry !== true)
    return refusal('unavailable', { retryable: true, retryAfter: retryAfterMs(response, now) })
  return refusal('refused')
}

/** The outcome an upload's `run()` resolves with when it failed. */
const resultOf = (error) => ({
  ok: false,
  reason: error.kind ?? 'refused',
  message: error.message,
  status: error.status,
  retryable: error.retryable === true,
  outcomeUnknown: error.outcomeUnknown === true,
  ...(error.kind === 'exists' && { conflictPath: error.conflictPath }),
  ...(error.kind === 'changed' && { currentHash: error.currentHash }),
})

/**
 * @param {object} options
 * @param {Function} options.api from createApi()
 */
export function createUploader({
  api,
  sleep: pause = sleep,
  now = Date.now,
  newId = () => crypto.randomUUID(),
  chunkBytes = CHUNK_BYTES,
  singleLimit = SINGLE_REQUEST_LIMIT,
}) {
  // Sends until the answer is a success, or one that sending again would not change.
  // `publishes`: the request can change the dataset, so a lost answer leaves that open.
  async function deliver(send, signal, { publishes = false } = {}) {
    const deadline = now() + RETRY_WINDOW_MS
    let serverErrors = 0
    // Whether an earlier try got no answer: the server may have done the work.
    let unanswered = false
    for (let attempt = 0; ; attempt++) {
      let failure
      try {
        const response = await send()
        if (response.ok) return response
        failure = await refusalOf(response, now)
      } catch (error) {
        if (error.kind !== 'network') {
          if (unanswered) error.outcomeUnknown = true
          throw error
        }
        failure = error
      }
      if (publishes && (failure.status === undefined || failure.status >= 500)) unanswered = true
      if (failure.status === 500) serverErrors++
      if (!PASSING_KINDS.has(failure.kind) || serverErrors >= MOST_SERVER_ERRORS || now() >= deadline) {
        if (unanswered && failure.retryable) failure.outcomeUnknown = true
        throw failure
      }
      try {
        await pause(failure.retryAfter ?? Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** attempt), signal)
      } catch (cause) {
        throw Object.assign(cancelledError(cause), { outcomeUnknown: unanswered })
      }
    }
  }

  // The entry of a successful upload. An answer cut off here leaves the file in place.
  const entryOf = (response) =>
    jsonOf(response).catch((error) => {
      throw Object.assign(error, { outcomeUnknown: true })
    })

  function chunkSession({ org, ds, path, size, overwrite, expectedHash, onProgress }) {
    const totalChunks = Math.max(1, Math.ceil(size / chunkBytes))
    const bytesOf = (index) => Math.min(size, (index + 1) * chunkBytes) - index * chunkBytes
    let fileId = null
    let commitSent = false
    let stored = new Set()

    const report = () => onProgress?.({ sent: [...stored].reduce((n, i) => n + bytesOf(i), 0), total: size })

    async function sendChunk(index, blob, signal) {
      fileId ??= newId()
      const form = new FormData()
      for (const [name, value] of Object.entries({
        fileId,
        chunkIndex: index,
        totalChunks,
        totalFileSize: size,
        chunkSize: chunkBytes,
        path,
        fileName: baseName(path),
      }))
        form.append(name, String(value))
      // Before the file part: the server reads the fields that come before it.
      if (overwrite) form.append('overwrite', 'true')
      form.append('chunk', blob, baseName(path))
      await deliver(() => api(chunkUrl(org, ds), { method: 'POST', body: form, signal }), signal)
      stored.add(index)
      report()
    }

    async function commit(signal) {
      const form = new FormData()
      if (overwrite) form.append('overwrite', 'true')
      if (expectedHash) form.append('expectedHash', expectedHash)
      const body = [...form.keys()].length ? form : undefined
      if (signal?.aborted) throw cancelledError()
      commitSent = true
      // The request is not cut by a cancel: the server would finish it unheard. The
      // waits around it are.
      const send = async () => {
        const response = await api(commitUrl(org, ds, fileId), { method: 'POST', body }, { signal })
        if (response.status === 409 && (await lacksChunks(response, signal)))
          throw new DroneDbError('incomplete', 'The server lacks chunks of the file', { retryable: true })
        return response
      }
      return entryOf(await deliver(send, signal, { publishes: true }))
    }

    // A commit refused "for now" is either still running or short of chunks: the status says which.
    async function lacksChunks(refused, signal) {
      if ((await readProblem(refused)).body?.noRetry !== false) return false
      const status = await api(chunkSessionUrl(org, ds, fileId), { signal })
      return status.ok && (await status.json()).missing?.length > 0
    }

    /** → the indexes the server still lacks; all of them when it holds no such upload. */
    async function missing(signal) {
      const all = Array.from({ length: totalChunks }, (_, i) => i)
      if (!fileId) return all
      let status
      try {
        status = await jsonOf(await deliver(() => api(chunkSessionUrl(org, ds, fileId), { signal }), signal))
      } catch (error) {
        if (error.status !== 404) throw error
        status = { missing: all }
      }
      stored = new Set(all.filter((i) => !status.missing.includes(i)))
      report()
      return status.missing
    }

    /** Gives the upload up: the next chunk starts a new one. Never waits for a session. */
    async function discard() {
      const id = fileId
      fileId = null
      commitSent = false
      stored = new Set()
      if (!id) return
      try {
        await api(chunkSessionUrl(org, ds, id), { method: 'DELETE' }, { wait: false })
      } catch {
        // Best effort: an upload the server cannot be told about expires there.
      }
    }

    return {
      sendChunk,
      commit,
      missing,
      discard,
      get commitSent() {
        return commitSent
      },
    }
  }

  // A commit whose answer was lost is asked again first: the server answers a repeat with
  // the entry, while sending the chunks again would compare the hash with our own file.
  async function sendBlob(session, blob, signal) {
    let resend = !session.commitSent
    for (let round = 0; ; round++) {
      if (resend) {
        for (const index of await session.missing(signal)) {
          const from = index * chunkBytes
          await session.sendChunk(index, blob.slice(from, from + chunkBytes), signal)
        }
      }
      try {
        return await session.commit(signal)
      } catch (error) {
        const lacking = error.kind === 'incomplete' || error.kind === 'notFound'
        if (!lacking || round > 0) throw error
        resend = true
      }
    }
  }

  async function sendWhole({ org, ds, path, overwrite, onProgress }, blob, id, signal) {
    const form = new FormData()
    form.append('path', path)
    form.append('overwrite', String(overwrite))
    form.append('file', blob, baseName(path))
    // The same id on every try: the server answers a repeat from its receipt.
    const init = { method: 'POST', body: form, headers: { 'X-Upload-Id': id }, signal }
    onProgress?.({ sent: 0, total: blob.size })
    const entry = await entryOf(await deliver(() => api(uploadUrl(org, ds), init), signal, { publishes: true }))
    onProgress?.({ sent: blob.size, total: blob.size })
    return entry
  }

  /**
   * A writer of one file of `size` bytes: `write(bytes)`, `close()` → the entry (kept in
   * `entry`), `abort()`,
   * the shape of the sink that a project export writes to. It holds one chunk while filling
   * and its copy while sending. It cannot be resumed: a failure ends the upload.
   */
  function sink({ size, signal, overwrite = false, expectedHash = null, ...target }) {
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('The size of a streamed upload must be known')
    const session = chunkSession({ ...target, size, overwrite, expectedHash })
    const buffer = new Uint8Array(Math.min(chunkBytes, size))
    let filled = 0
    let index = 0
    let written = 0
    let finished = false
    let uploaded = null

    async function flush() {
      await session.sendChunk(index++, new Blob([buffer.subarray(0, filled)]), signal)
      filled = 0
    }

    async function abort() {
      if (finished) return
      finished = true
      await session.discard()
    }

    async function guarded(work) {
      try {
        if (finished) throw new DroneDbError('refused', 'The upload has ended')
        if (signal?.aborted) throw cancelledError()
        return await work()
      } catch (error) {
        const known = isAbort(error) ? cancelledError(error) : error
        await abort()
        throw known
      }
    }

    const wrongSize = () => new DroneDbError('sizeMismatch', `The file is not the announced ${size} bytes`)

    return {
      streaming: true,
      write: (bytes) =>
        guarded(async () => {
          if (written + bytes.byteLength > size) throw wrongSize()
          written += bytes.byteLength
          for (let at = 0; at < bytes.byteLength;) {
            // Sent only when more follows, so that close() has the last chunk.
            if (filled === buffer.length) await flush()
            const part = bytes.subarray(at, at + buffer.length - filled)
            buffer.set(part, filled)
            filled += part.length
            at += part.length
          }
        }),
      close: () =>
        guarded(async () => {
          if (written !== size) throw wrongSize()
          await flush()
          uploaded = await session.commit(signal)
          finished = true
          return uploaded
        }),
      abort,
      /** The entry of the dataset once closed, for a caller whose writer drops it. */
      get entry() {
        return uploaded
      },
    }
  }

  function blobUpload(blob, { overwrite = false, expectedHash = null, chunked = false, ...target }) {
    const whole = !chunked && !expectedHash && !/\.websfm$/i.test(target.path) && blob.size <= singleLimit
    const session = whole ? null : chunkSession({ ...target, size: blob.size, overwrite, expectedHash })
    let singleId = null

    async function discard() {
      singleId = null
      await session?.discard()
    }

    return {
      async run({ signal } = {}) {
        try {
          if (signal?.aborted) throw cancelledError()
          const entry = whole
            ? await sendWhole({ ...target, overwrite }, blob, (singleId ??= newId()), signal)
            : await sendBlob(session, blob, signal)
          return { ok: true, entry }
        } catch (error) {
          let failure = error
          if (isAbort(error)) failure = Object.assign(cancelledError(error), { outcomeUnknown: error.outcomeUnknown })
          if (!(failure instanceof DroneDbError)) throw error
          // A single request cut by a cancel may have arrived whole.
          if (failure.kind === 'cancelled' && whole) failure.outcomeUnknown = true
          if (!failure.retryable) await discard()
          return resultOf(failure)
        }
      },
      discard,
    }
  }

  function streamUpload(stream, options) {
    return {
      async run({ signal } = {}) {
        const out = sink({ ...options, signal })
        const reader = stream.getReader()
        const stop = () => reader.cancel().catch(() => {})
        signal?.addEventListener('abort', stop, { once: true })
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            await out.write(value)
          }
          return { ok: true, entry: await out.close() }
        } catch (error) {
          await Promise.all([out.abort(), stop()])
          const failure = signal?.aborted && !(error instanceof DroneDbError) ? cancelledError(error) : error
          if (!(failure instanceof DroneDbError)) throw error
          return { ...resultOf(failure), retryable: false }
        } finally {
          signal?.removeEventListener('abort', stop)
        }
      },
      discard: async () => {},
    }
  }

  return {
    /**
     * @param {object} options
     * @param {string} options.org
     * @param {string} options.ds
     * @param {string} options.path dataset path of the file
     * @param {Blob | ReadableStream<Uint8Array>} options.source
     * @param {number} [options.size] needed for a stream
     * @param {boolean} [options.overwrite] replace a file of that name
     * @param {string | null} [options.expectedHash] the hash of the file to be replaced
     * @param {boolean} [options.chunked] send in chunks whatever the size
     * @param {(p: { sent: number, total: number }) => void} [options.onProgress]
     * @returns {{ run: (o?: { signal?: AbortSignal }) => Promise<object>, discard: () => Promise<void> }}
     *   `run` resolves with `{ ok: true, entry }` or `{ ok: false, reason, message, status,
     *   retryable, outcomeUnknown, conflictPath?, currentHash? }`
     */
    upload({ source, ...options }) {
      return source instanceof Blob ? blobUpload(source, options) : streamUpload(source, options)
    },
    sink,
  }
}
