// Chunked CPU → GPU uploads for WebGPU buffers and 8-bit 2D / 2D-array textures.
//
// Why: wgpu (Firefox's WebGPU engine, via gpu-allocator) places every queue.writeBuffer
// and queue.writeTexture staging allocation in a host-visible, device-local Vulkan heap
// (PCIe BAR1) without falling back to host RAM when that heap's VK_EXT_memory_budget
// threshold is reached, and turns a staging OOM inside writeBuffer or writeTexture into
// a lost device. On a discrete GPU without resizable BAR (a ~256 MiB BAR1 window shared
// with other processes, where NVIDIA's Linux driver also subtracts system-wide BAR1
// usage from the reported budget), staging ~25 MiB or more at once loses the device with
// "Out of memory".
//
// Submitting each ≤ 4 MiB slice while the GPU queue is idle lets wgpu reclaim and reuse
// one staging block before the next slice arrives, capping live BAR1 staging without
// waiting on Firefox's 100 ms onSubmittedWorkDone timer.
//
// Each slice is thereby work of its own for the driver, which can cancel it without a word
// (workQueue.js) while what reads it still runs. So each leaves a mark: a number that is used
// once, so that nothing an older submit left can stand for it, in a ring of marks, one for each
// device. Whoever reads an upload copies its marks into its own readback and checks them there
// (`uploadProof`), until they were seen once.
//
// A mark must not arrive where its slice did not, and a write of the CPU promises nothing of the
// kind. Dawn puts it straight into a buffer that is idle and that the computer can reach, in no
// submit at all, and Chrome gives a larger one to the driver in a submit of its own. So a slice
// and its number go as one write to a stage on the GPU, and one submit copies both on from there:
// without the write the stage holds the number of an older slice, without the copy the ring does.
//
// Worker-only (touches WebGPU objects) — never import from core/*.

import { GPU_UPLOAD_CHUNK_BYTES, UPLOAD_HEAD_BYTES, UPLOAD_MARKS } from '../../core/vramPlan.js'

export { GPU_UPLOAD_CHUNK_BYTES }

const STAGE_BYTES = UPLOAD_HEAD_BYTES + GPU_UPLOAD_CHUNK_BYTES
const rings = new WeakMap() // GPUDevice → the buffer of its marks, freed with it
const stages = new WeakMap() // GPUDevice → its stage, until `releaseStage`
let marked = 0 // the submits marked so far: the last one's number
let staged = null // the bytes of a stage as the CPU puts them together: the number, then the slice

function heldBuffer(held, device, size) {
  let buffer = held.get(device)
  if (!buffer) {
    buffer = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    held.set(device, buffer)
  }
  return buffer
}
const ringOf = (device) => heldBuffer(rings, device, UPLOAD_MARKS * 4)

/**
 * Free the stage of `device`, at the end of what uploaded, whether it went well or not (the stage
 * may be what found no memory). The next upload makes a new one; no submit reads one of another.
 */
export function releaseStage(device) {
  stages.get(device)?.destroy()
  stages.delete(device)
}

/**
 * One submit with its mark: `encode(encoder, stage, at)` gives it the copies it is for. Of a slice
 * of an upload they start at byte `at` of the buffer `stage`, where the `bytes` (a multiple of 4)
 * are that `fill(target)` puts in. → its mark, { first, count }
 */
export function markedSubmit(device, encode, bytes = 0, fill = null) {
  const stage = heldBuffer(stages, device, STAGE_BYTES)
  const first = ++marked
  staged ??= new Uint8Array(STAGE_BYTES)
  new Uint32Array(staged.buffer, 0, 1)[0] = first
  fill?.(staged.subarray(UPLOAD_HEAD_BYTES, UPLOAD_HEAD_BYTES + bytes))
  device.queue.writeBuffer(stage, 0, staged, 0, bytes ? UPLOAD_HEAD_BYTES + bytes : 4)
  const encoder = device.createCommandEncoder()
  encode(encoder, stage, UPLOAD_HEAD_BYTES)
  encoder.copyBufferToBuffer(stage, 0, ringOf(device), (first % UPLOAD_MARKS) * 4, 4)
  device.queue.submit([encoder.finish()])
  return { first, count: 1 }
}

// The marks of `n` submits, each made by `submit(i)` as above.
function markEach(n, submit) {
  const mark = { first: marked + 1, count: 0 }
  for (; mark.count < n; mark.count++) submit(mark.count)
  return mark
}

/**
 * What shows in a readback that the uploads of `marks` arrived: `bytes` of it, from `at` on,
 * which `copy(encoder, buffer, at)` fills; `missing(words, at)` → the marks of those that did
 * not (`words`: the readback as Uint32Array, `at` still in bytes).
 */
export function uploadProof(device, marks) {
  const parts = [] // { mark, from: its first slot's word in the proof }
  let words = 0
  for (const mark of new Set(marks)) {
    parts.push({ mark, from: words })
    words += mark.count
  }
  return {
    bytes: words * 4,
    copy(encoder, to, at) {
      for (const { mark, from } of parts)
        for (let k = 0; k < mark.count;) {
          const slot = (mark.first + k) % UPLOAD_MARKS
          const n = Math.min(mark.count - k, UPLOAD_MARKS - slot)
          encoder.copyBufferToBuffer(ringOf(device), slot * 4, to, at + (from + k) * 4, n * 4)
          k += n
        }
    },
    missing(readback, at) {
      const base = at / 4
      const arrived = ({ mark, from }) => {
        for (let k = 0; k < mark.count; k++) if (readback[base + from + k] !== mark.first + k) return false
        return true
      }
      return parts.filter((p) => !arrived(p)).map((p) => p.mark)
    },
  }
}

function asBytes(data) {
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return new Uint8Array(data)
}

/**
 * Copy `data` into `buffer` at `bufferOffset` in slices of at most `chunkBytes` (up to
 * GPU_UPLOAD_CHUNK_BYTES), submitting the queue after each slice so staging memory can be
 * reclaimed on an idle queue before the next slice is staged. → the mark of its submits,
 * { first, count }
 */
export function writeBufferChunked(device, buffer, data, bufferOffset = 0, chunkBytes = GPU_UPLOAD_CHUNK_BYTES) {
  const bytes = asBytes(data)
  // WebGPU requires the byte offsets and sizes of a copy between buffers to be multiples of 4.
  const step = Math.max(4, Math.floor(chunkBytes / 4) * 4)
  return markEach(Math.ceil(bytes.byteLength / step), (i) => {
    const off = i * step
    const part = bytes.subarray(off, off + step)
    const size = Math.ceil(part.byteLength / 4) * 4
    markedSubmit(
      device,
      (encoder, stage, at) => encoder.copyBufferToBuffer(stage, at, buffer, bufferOffset + off, size),
      size,
      (target) => {
        target.set(part)
        target.fill(0, part.byteLength)
      },
    )
  })
}

/**
 * Copy one tightly packed 1-byte-per-texel (`r8unorm`) `w × h` plane into `layer` of
 * `texture` in row bands of at most `chunkBytes`, submitting after each band. → as above
 */
export function writeR8TextureLayerChunked(
  device,
  texture,
  data,
  w,
  h,
  layer = 0,
  chunkBytes = GPU_UPLOAD_CHUNK_BYTES,
) {
  const bytes = asBytes(data)
  const bytesPerRow = Math.ceil(w / 256) * 256 // as WebGPU asks of a copy to a texture
  const rowsPerBand = Math.max(1, Math.floor(chunkBytes / bytesPerRow))
  return markEach(w > 0 && h > 0 ? Math.ceil(h / rowsPerBand) : 0, (i) => {
    const y = i * rowsPerBand
    const rows = Math.min(rowsPerBand, h - y)
    markedSubmit(
      device,
      (encoder, stage, offset) =>
        encoder.copyBufferToTexture({ buffer: stage, offset, bytesPerRow }, { texture, origin: [0, y, layer] }, [
          w,
          rows,
          1,
        ]),
      rows * bytesPerRow,
      (target) => {
        for (let row = 0; row < rows; row++)
          target.set(bytes.subarray((y + row) * w, (y + row + 1) * w), row * bytesPerRow)
      },
    )
  })
}
