// Downloads of dataset files into sinks the caller gives, a few at a time. A file that
// arrived stays; a file cut short keeps its bytes and goes on from there with a range
// request.
//
// A sink holds one file:
//   size()        → Promise<number>, the bytes it already has
//   open(offset)  → Promise<{ write(bytes), close(), abort() }>: keeps the first `offset`
//                   bytes and appends; close() keeps what was written, abort() drops it
//   read()        → Promise<Blob>, optional: the whole file, to check its hash
// A file may have deliver() → Promise: it takes the file from its sink once it is whole
// and checked, before the file counts as done.
//
// The size of every file is checked. The SHA-256 of the dataset entry is checked only for
// a file that did not come in one answer of this queue: one put together from parts, or
// one found complete at the start, which an earlier page may have put together. Only there
// can bytes of two versions meet. WebCrypto has no streaming digest, so checking every file
// would mean reading each one back into memory; one answer has TLS and the size for it.

import { MAX_PARALLEL_DOWNLOADS } from '../../core/dronedb/protocol.js'
import { mapConcurrent } from '../concurrency.js'
import { createEmitter } from './emitter.js'
import { DroneDbError, cancelledError, isAbort } from './errors.js'
import { canCheckHash, contentRange, errorFromResponse, hasHash, validatorOf } from './http.js'

const sizeMismatch = (file, got) =>
  new DroneDbError('sizeMismatch', `The server sent ${got} bytes of a file of ${file.size}`, { retryable: true })

const storageError = (cause) =>
  new DroneDbError('storage', cause?.message || 'The file could not be written', { cause, retryable: true })

// Failures of the sink and of the connection leave different things behind.
async function inStorage(work) {
  try {
    return await work()
  } catch (cause) {
    throw storageError(cause)
  }
}

const discard = (response) => response.body?.cancel().catch(() => {})
const empty = (sink) => inStorage(async () => (await sink.open(0)).close())

/**
 * @param {object} options
 * @param {Function} options.api from createApi()
 * @param {{ id: string, url: string, size: number, hash?: string, sink: object,
 *   deliver?: () => Promise<void> }[]} options.files
 *
 * Events: `file` ({ id, status: 'loading' | 'done' | 'failed', error? }) and `progress`
 * ({ loadedBytes, totalBytes, doneFiles, failedFiles, totalFiles }).
 */
export function createDownloadQueue({ api, files, concurrency = MAX_PARALLEL_DOWNLOADS }) {
  const events = createEmitter()
  // `oneAnswer`: what the sink holds came in one answer of this queue.
  const records = files.map((file) => ({
    file,
    done: false,
    error: null,
    loaded: 0,
    validator: null,
    oneAnswer: false,
  }))
  const totalBytes = files.reduce((n, f) => n + f.size, 0)
  let controller = null
  let running = null

  const progress = () =>
    events.emit('progress', {
      loadedBytes: records.reduce((n, r) => n + r.loaded, 0),
      totalBytes,
      doneFiles: records.filter((r) => r.done).length,
      failedFiles: records.filter((r) => r.error).length,
      totalFiles: records.length,
    })

  function setLoaded(record, bytes) {
    record.loaded = bytes
    progress()
  }

  async function request(record, from, signal) {
    const headers = {}
    if (from > 0) {
      headers.Range = `bytes=${from}-`
      // A file changed since the first part answers 200 with all of it.
      if (record.validator) headers['If-Range'] = record.validator
    }
    return api(record.file.url, { headers, signal, cache: 'no-store' })
  }

  // → the offset the body of the answer starts at
  async function offsetOf(record, response, asked) {
    if (response.status !== 206) return 0
    const range = contentRange(response)
    if (range?.start === asked && range.total === record.file.size) return asked
    await discard(response)
    await empty(record.file.sink)
    throw sizeMismatch(record.file, range?.total ?? 'an unknown number of')
  }

  async function receive(record, response, offset, signal) {
    const { file } = record
    const writer = await inStorage(() => file.sink.open(offset)).catch(async (error) => {
      await discard(response)
      throw error
    })
    record.oneAnswer = offset === 0
    const reader = response.body.getReader()
    let received = offset
    setLoaded(record, received)
    for (;;) {
      let chunk
      try {
        chunk = await reader.read()
      } catch (cause) {
        // Keep what came: the next try asks for the rest.
        await inStorage(() => writer.close())
        if (isAbort(cause) || signal.aborted) throw cancelledError(cause)
        throw new DroneDbError('network', 'The download stopped', { cause, retryable: true })
      }
      if (chunk.done) break
      received += chunk.value.byteLength
      if (received > file.size) break
      try {
        await writer.write(chunk.value)
      } catch (cause) {
        await Promise.allSettled([writer.abort(), reader.cancel()])
        throw storageError(cause)
      }
      setLoaded(record, received)
    }
    if (received !== file.size) {
      await Promise.allSettled([writer.abort(), reader.cancel()])
      await empty(file.sink)
      setLoaded(record, 0)
      throw sizeMismatch(file, received)
    }
    await inStorage(() => writer.close())
  }

  // Whether the complete file in the sink is the one of its entry; empties the sink when not.
  async function isIntact(record) {
    const { sink, hash, size } = record.file
    if (record.oneAnswer || !sink.read || !canCheckHash(hash, size)) return true
    if (await inStorage(async () => hasHash(await sink.read(), hash))) return true
    await empty(sink)
    setLoaded(record, 0)
    return false
  }

  async function fetchFile(record, signal) {
    const { file } = record
    let have = await inStorage(() => file.sink.size())
    // An empty file is still asked for, so that the sink makes it.
    if (have === file.size && have > 0) {
      if (await isIntact(record)) return setLoaded(record, have)
      have = 0
    }
    if (have > file.size) have = 0
    let response = await request(record, have, signal)
    // The server has fewer bytes than the part: it is another file now.
    if (response.status === 416 && have > 0) {
      await discard(response)
      have = 0
      response = await request(record, have, signal)
    }
    if (!response.ok) throw await errorFromResponse(response)
    const offset = await offsetOf(record, response, have)
    record.validator = validatorOf(response)
    await receive(record, response, offset, signal)
    if (!(await isIntact(record)))
      throw new DroneDbError('hashMismatch', 'The file is not the one of the dataset entry', { retryable: true })
  }

  async function runOne(record, signal) {
    if (signal.aborted) return
    const { id } = record.file
    events.emit('file', { id, status: 'loading' })
    try {
      await fetchFile(record, signal)
      if (record.file.deliver) await inStorage(record.file.deliver)
      record.done = true
      events.emit('file', { id, status: 'done' })
    } catch (error) {
      if (isAbort(error) || error.kind === 'cancelled') return
      record.error = error
      events.emit('file', { id, status: 'failed', error })
    }
    progress()
  }

  const summary = (cancelled) => ({
    cancelled,
    done: records.filter((r) => r.done).map((r) => r.file.id),
    failed: records.filter((r) => r.error).map((r) => ({ id: r.file.id, error: r.error })),
    pending: records.filter((r) => !r.done && !r.error).map((r) => r.file.id),
  })

  async function downloadMissing() {
    controller = new AbortController()
    const { signal } = controller
    const missing = records.filter((r) => !r.done)
    for (const record of missing) record.error = null
    await mapConcurrent(missing, Math.min(concurrency, MAX_PARALLEL_DOWNLOADS), (r) => runOne(r, signal))
    return summary(signal.aborted)
  }

  /** Downloads every file that is not there yet; never rejects for a file. */
  function start() {
    running ??= downloadMissing().finally(() => {
      running = null
    })
    return running
  }

  return {
    on: events.on,
    start,
    retry: start,
    cancel: () => controller?.abort(),
  }
}
