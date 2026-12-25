// A file of a dataset read by ranges, as far as a ZIP reader needs a Blob: size, slice,
// arrayBuffer, stream and text. It reads the directory and single entries of a project
// file of many gigabytes without downloading it. It is not a Blob: what writes to OPFS
// takes its stream().
//
// A project file has several small entries for each photo, one after the other, and the
// server may limit the downloads of a user. So the last bytes read are kept in memory
// with what follows them: reads that go on from there ask for more each time, up to a
// block, and a read elsewhere starts small again (the directory, one entry).

import { DroneDbError, cancelledError, isAbort } from './errors.js'
import { contentRange, errorFromResponse, sleep, unavailableError, validatorOf, waitOut } from './http.js'

const FIRST_READ_BYTES = 64 * 1024
const BLOCK_BYTES = 16 * 1024 * 1024
// The most a reader gets in one piece, so that a slow one does not queue whole blocks.
const PIECE_BYTES = 1024 * 1024

const changed = () => new DroneDbError('changed', 'The file changed on the server while it was read')

const discard = (response) => response.body?.cancel().catch(() => {})

// Reads the body of an answer into `target`. → the bytes that came before it ended or
// the connection was lost, and the error of the latter.
async function fill(target, response) {
  const reader = response.body.getReader()
  let filled = 0
  for (;;) {
    let next
    try {
      next = await reader.read()
    } catch (error) {
      if (isAbort(error)) throw cancelledError(error)
      return { filled, error }
    }
    if (next.done) return { filled }
    if (filled + next.value.byteLength > target.length) {
      await reader.cancel().catch(() => {})
      throw new DroneDbError('rangeNotSupported', 'The server sent more than the range asked for')
    }
    target.set(next.value, filled)
    filled += next.value.byteLength
  }
}

function sliceIndex(value, size) {
  const at = Math.trunc(value)
  return at < 0 ? Math.max(0, size + at) : Math.min(at, size)
}

function view(file, start, end) {
  const size = end - start
  const stream = () => {
    let at = start
    return new ReadableStream({
      async pull(controller) {
        if (at === end) return controller.close()
        const piece = await file.read(at, end)
        at += piece.length
        controller.enqueue(piece)
      },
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
 * @param {{ signal?: AbortSignal, blockBytes?: number, onWaiting?: (waiting: boolean) => void,
 *   sleep?: Function, now?: () => number }} [options] `blockBytes`: the longest range asked
 *   for; up to two blocks are in memory at once. `onWaiting`: a read waits for a server
 *   that is away, or goes on
 */
export async function openRangeBlob(
  api,
  url,
  { signal, blockBytes = BLOCK_BYTES, onWaiting = () => {}, sleep: pause = sleep, now = Date.now } = {},
) {
  const request = (start, last) => api(url, { headers: { Range: `bytes=${start}-${last}` }, cache: 'no-store', signal })

  async function refused(response) {
    if (!response.ok) return (await unavailableError(response, now)) ?? errorFromResponse(response)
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

  async function answer(start, last) {
    const response = await request(start, last)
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
    return response
  }

  // An answer that stops is gone on with from its last byte. While no byte comes, the
  // connection is waited for.
  async function fetchRange(start, length) {
    const bytes = new Uint8Array(length)
    let have = 0
    while (have < length) {
      const next = async () => {
        const response = await answer(start + have, start + length - 1)
        onWaiting(false)
        const { filled, error } = await fill(bytes.subarray(have), response)
        if (!filled) throw new DroneDbError('network', 'The download stopped', { cause: error, retryable: true })
        return filled
      }
      have += await waitOut(next, { signal, sleep: pause, now, onWait: () => onWaiting(true) })
    }
    return bytes
  }

  // The bytes in memory, from `start`, and how many the next read that goes on asks for.
  let held = { start: 0, bytes: new Uint8Array(0) }
  let ahead = 0

  // → a copy of the bytes from `start`: at least one, not past `end` (start < end).
  async function read(start, end) {
    let { start: from, bytes } = held
    if (start < from || start >= from + bytes.length) {
      const goesOn = ahead > 0 && start >= from && start <= from + bytes.length + ahead
      ahead = Math.min(blockBytes, goesOn ? ahead * 2 : FIRST_READ_BYTES)
      const length = Math.min(total - start, Math.max(ahead, Math.min(end - start, blockBytes)))
      from = start
      bytes = await fetchRange(start, length)
      held = { start, bytes }
    }
    return bytes.slice(start - from, Math.min(end - from, start - from + PIECE_BYTES))
  }

  return view({ read }, 0, total)
}
