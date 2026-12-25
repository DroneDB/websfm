// A file of a dataset read by ranges, as far as a ZIP reader needs a Blob: size, slice,
// arrayBuffer, stream and text. It reads the directory and single entries of a project
// file of many gigabytes without downloading it. It is not a Blob: what writes to OPFS
// takes its stream().

import { DroneDbError } from './errors.js'
import { contentRange, errorFromResponse, validatorOf } from './http.js'

const changed = () => new DroneDbError('changed', 'The file changed on the server while it was read')

const discard = (response) => response.body?.cancel().catch(() => {})

// The bytes of one answer, as they come, checked to be exactly as many as asked for.
function exactly(length) {
  let seen = 0
  const wrong = () => new DroneDbError('network', 'The server sent only part of a range', { retryable: true })
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > length) throw wrong()
      controller.enqueue(chunk)
    },
    flush() {
      if (seen !== length) throw wrong()
    },
  })
}

function sliceIndex(value, size) {
  const at = Math.trunc(value)
  return at < 0 ? Math.max(0, size + at) : Math.min(at, size)
}

function view(file, start, end) {
  const size = end - start
  const stream = () => {
    let body = null
    let reader = null
    return new ReadableStream({
      async pull(controller) {
        body ??= size ? await file.read(start, end) : null
        reader ??= body?.getReader()
        const next = reader ? await reader.read() : { done: true }
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
      cancel: (reason) => reader?.cancel(reason),
    })
  }
  return {
    size,
    stream,
    slice(from = 0, to = size) {
      const first = sliceIndex(from, size)
      return view(file, start + first, start + Math.max(first, sliceIndex(to, size)))
    },
    arrayBuffer: () => new Response(stream()).arrayBuffer(),
    text: () => new Response(stream()).text(),
  }
}

/**
 * @param {Function} api from createApi()
 * @param {string} url the download address of the file
 * @param {{ signal?: AbortSignal }} [options]
 */
export async function openRangeBlob(api, url, { signal } = {}) {
  const request = (start, last) => api(url, { headers: { Range: `bytes=${start}-${last}` }, cache: 'no-store', signal })

  async function refused(response) {
    if (!response.ok) return errorFromResponse(response)
    await discard(response)
    return new DroneDbError('rangeNotSupported', 'The server did not answer with the range asked for')
  }

  const first = await request(0, 0)
  const range = contentRange(first)
  // No byte can be asked of an empty file.
  const isEmpty = first.status === 416 && range?.total === 0
  if (!isEmpty && (first.status !== 206 || !range)) throw await refused(first)
  await discard(first)
  const { total } = range
  const validator = validatorOf(first)

  async function read(start, end) {
    const response = await request(start, end - 1)
    if (response.status === 416) {
      await discard(response)
      throw changed()
    }
    const got = contentRange(response)
    if (response.status !== 206 || got?.start !== start) throw await refused(response)
    if (got.total !== total || validatorOf(response) !== validator) {
      await discard(response)
      throw changed()
    }
    return response.body.pipeThrough(exactly(end - start))
  }

  return view({ read }, 0, total)
}
