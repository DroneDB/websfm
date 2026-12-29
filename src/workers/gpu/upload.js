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
// (workQueue.js) while what reads it still runs. So each submit here also writes a number into
// a ring of marks, one for each device: a number that is used once, so that nothing an older
// submit left can stand for it. Whoever reads an upload copies its marks into its own readback
// and checks them there (`uploadProof`), until they were seen once.
//
// Worker-only (touches WebGPU objects) — never import from core/*.

import { UPLOAD_MARKS } from '../../core/vramPlan.js'

export const GPU_UPLOAD_CHUNK_BYTES = 4 * 2 ** 20

const rings = new WeakMap() // GPUDevice → the buffer of its marks
let marked = 0 // the submits marked so far: the last one's number

function ringOf(device) {
  let ring = rings.get(device)
  if (!ring) {
    const usage = GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    rings.set(device, (ring = device.createBuffer({ size: UPLOAD_MARKS * 4, usage })))
  }
  return ring
}

/** Mark the next submit, which the write then belongs to. → its mark, { first, count } */
export function markSubmit(device) {
  const first = ++marked
  device.queue.writeBuffer(ringOf(device), (first % UPLOAD_MARKS) * 4, new Uint32Array([first]))
  return { first, count: 1 }
}

// The marks of `n` submits, each made by `submit(i)`.
function markEach(device, n, submit) {
  const mark = { first: marked + 1, count: 0 }
  for (; mark.count < n; mark.count++) {
    submit(mark.count)
    markSubmit(device)
    device.queue.submit([])
  }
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
 * Copy `data` into `buffer` at `bufferOffset` in slices of at most `chunkBytes`,
 * submitting the queue after each slice so staging memory can be reclaimed on an idle
 * queue before the next slice is staged. → the mark of its submits, { first, count }
 */
export function writeBufferChunked(device, buffer, data, bufferOffset = 0, chunkBytes = GPU_UPLOAD_CHUNK_BYTES) {
  const bytes = asBytes(data)
  // WebGPU requires writeBuffer byte offsets and sizes to be multiples of 4.
  const step = Math.max(4, Math.floor(chunkBytes / 4) * 4)
  return markEach(device, Math.ceil(bytes.byteLength / step), (i) => {
    const off = i * step
    const len = Math.min(step, bytes.byteLength - off)
    if (len % 4 === 0) {
      device.queue.writeBuffer(buffer, bufferOffset + off, bytes, off, len)
    } else {
      const tail = new Uint8Array(Math.ceil(len / 4) * 4)
      tail.set(bytes.subarray(off, off + len))
      device.queue.writeBuffer(buffer, bufferOffset + off, tail, 0, tail.byteLength)
    }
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
  const rowsPerBand = Math.max(1, Math.floor(chunkBytes / w))
  return markEach(device, w > 0 && h > 0 ? Math.ceil(h / rowsPerBand) : 0, (i) => {
    const y = i * rowsPerBand
    const rows = Math.min(rowsPerBand, h - y)
    device.queue.writeTexture(
      { texture, origin: [0, y, layer] },
      bytes,
      { offset: y * w, bytesPerRow: w, rowsPerImage: rows },
      { width: w, height: rows, depthOrArrayLayers: 1 },
    )
  })
}
