// The WebGPU side of the VRAM measurement (core/vramProbe.js): pieces of video memory,
// copies from them, and the speeds of an upload and a readback. Worker-only.

import { walkVram } from '../../core/vramProbe.js'
import { writeBufferChunked } from './upload.js'

const MiB = 2 ** 20
const PIECE_BYTES = 256 * MiB
const CHUNK_BYTES = 16 * MiB // one copy
const ROUND_BYTES = 512 * MiB // the copies of one measurement, spread over the pieces
const TRANSFER_BYTES = 64 * MiB // of the upload and the readback
// Past this wait for an empty queue (Firefox answers on a 100 ms timer) a copy cannot be
// timed, and Firefox loses the device on a card that is full: nothing is measured.
const MAX_WAIT_MS = 20

const UNKNOWN = { usableVramBytes: null, uploadBps: null, readbackBps: null }

/**
 * @param {GPUDevice} device
 * @param {{ceilingBytes: number, limitMs: number}} limits  see walkVram
 * @returns {Promise<{usableVramBytes, uploadBps, readbackBps}>} null where it could not
 *   be measured
 */
export async function probeVram(device, { ceilingBytes, limitMs }) {
  const done = () => device.queue.onSubmittedWorkDone()
  const timed = async (work) => {
    const from = performance.now()
    await work()
    return performance.now() - from
  }
  const waits = []
  await done()
  for (let i = 0; i < 3; i++) waits.push(await timed(done))
  const wait = waits.sort((a, b) => a - b)[1]
  if (wait > MAX_WAIT_MS) return UNKNOWN
  const perSecond = (bytes, ms) => (bytes / Math.max(ms - wait, ms / 10, 0.01)) * 1000

  const owned = []
  const buffer = (size, usage) => {
    const b = device.createBuffer({ size, usage })
    owned.push(b)
    return b
  }
  const submit = (encode) => {
    const enc = device.createCommandEncoder()
    encode(enc)
    device.queue.submit([enc.finish()])
  }
  const pieceBytes = Math.min(PIECE_BYTES, device.limits.maxBufferSize)
  const pieces = []
  try {
    const scratch = buffer(CHUNK_BYTES, GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC)
    const { usableBytes } = await walkVram({
      pieceBytes,
      ceilingBytes,
      limitMs,
      add: async () => {
        device.pushErrorScope('out-of-memory')
        const piece = buffer(pieceBytes, GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST)
        // Written once, so that the memory is taken before anything is timed.
        submit((enc) => enc.clearBuffer(piece))
        await done()
        if (await device.popErrorScope()) return false
        pieces.push(piece)
        return true
      },
      speed: async () => {
        const perPiece = pieceBytes / CHUNK_BYTES
        const ms = await timed(async () => {
          submit((enc) => {
            for (let i = 0; i < ROUND_BYTES / CHUNK_BYTES; i++) {
              const at = (Math.floor(i / pieces.length) % perPiece) * CHUNK_BYTES
              enc.copyBufferToBuffer(pieces[i % pieces.length], at, scratch, 0, CHUNK_BYTES)
            }
          })
          await done()
        })
        return perSecond(ROUND_BYTES, ms)
      },
    })
    if (!usableBytes) return UNKNOWN
    const bytes = Math.min(TRANSFER_BYTES, pieceBytes)
    const data = new Uint8Array(bytes)
    const uploadMs = await timed(async () => {
      writeBufferChunked(device, pieces[0], data)
      await done()
    })
    const read = buffer(bytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ)
    const readMs = await timed(async () => {
      submit((enc) => enc.copyBufferToBuffer(pieces[0], 0, read, 0, bytes))
      await read.mapAsync(GPUMapMode.READ)
    })
    return {
      usableVramBytes: usableBytes,
      uploadBps: perSecond(bytes, uploadMs),
      readbackBps: perSecond(bytes, readMs),
    }
  } finally {
    for (const b of owned) b.destroy()
    // The memory is free before the step takes its own.
    await done().catch(() => {})
  }
}
