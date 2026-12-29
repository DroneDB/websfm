// GPU time per kind of pass, from timestamp queries, for a measurement run. Off unless
// this worker was told to measure: a message carrying `gpuMeasure: true` (the bench sets
// it on its jobs) or setGpuMeasurement(true). Off, or without the adapter's
// `timestamp-query`, the passes are encoded exactly as without this module; on, they only
// gain timestampWrites and the commands that read them back: no shader, input or result
// changes. A worker has one device, so the totals are the worker's, until taken.

// Passes being read back at once. A pass beyond that goes untimed and is counted.
const SLOTS = 256
// resolveQuerySet writes at multiples of 256 bytes.
const RESOLVE_STRIDE = 256

let measuring = false

export function setGpuMeasurement(on) {
  measuring = !!on
}
export function gpuMeasurement() {
  return measuring
}

// Registered as the module loads, so ahead of the worker's own message handler: the
// switch is set before the job that carries it asks for a device.
if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', (e) => {
    if (e.data?.gpuMeasure) measuring = true
  })
}

let passes = new Map() // type → { count, ns, longest }
let intervals = [] // [begin, end] in the device's nanoseconds
let dropped = 0
const reading = new Set()
const timers = new WeakMap() // GPUDevice → timer

function record(type, begin, end) {
  if (end < begin) return void dropped++ // the GPU's clock was reset between the two
  const p = passes.get(type) ?? { count: 0, ns: 0n, longest: 0n }
  p.count++
  p.ns += end - begin
  if (end - begin > p.longest) p.longest = end - begin
  passes.set(type, p)
  intervals.push([begin, end])
}

function createTimer(device) {
  const querySet = device.createQuerySet({ type: 'timestamp', count: 2 * SLOTS })
  const resolved = device.createBuffer({
    size: SLOTS * RESOLVE_STRIDE,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  })
  const free = Array.from({ length: SLOTS }, (_, i) => SLOTS - 1 - i)
  const buffers = []
  return {
    // One pass of kind `type`, or null (no slot). → { descriptor, resolve(encoder),
    // read() }: the descriptor's members go into the pass descriptor, resolve() after the
    // pass ended, on its encoder, and read() once that encoder was submitted.
    begin(type) {
      const slot = free.pop()
      if (slot === undefined) {
        dropped++
        return null
      }
      const read = (buffers[slot] ??= device.createBuffer({
        size: 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      }))
      return {
        descriptor: {
          timestampWrites: { querySet, beginningOfPassWriteIndex: 2 * slot, endOfPassWriteIndex: 2 * slot + 1 },
        },
        resolve(encoder) {
          encoder.resolveQuerySet(querySet, 2 * slot, 2, resolved, slot * RESOLVE_STRIDE)
          encoder.copyBufferToBuffer(resolved, slot * RESOLVE_STRIDE, read, 0, 16)
        },
        read() {
          const done = read
            .mapAsync(GPUMapMode.READ)
            .then(() => {
              const [begin, end] = new BigUint64Array(read.getMappedRange())
              record(type, begin, end)
              read.unmap()
              free.push(slot)
            })
            // A lost device: its passes go untimed.
            .catch(() => void dropped++)
            .finally(() => reading.delete(done))
          reading.add(done)
          return done
        },
      }
    },
  }
}

/** The device's pass timer, or null when the worker does not measure or cannot. */
export function passTimer(device) {
  if (!measuring || !device?.features?.has('timestamp-query')) return null
  let timer = timers.get(device)
  if (!timer) timers.set(device, (timer = createTimer(device)))
  return timer
}

// The share of the time from the first pass to the last that no pass covers, in ns.
function idleBetween(list) {
  const sorted = [...list].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  let idle = 0n
  let reached = sorted[0][1]
  for (const [begin, end] of sorted) {
    if (begin > reached) idle += begin - reached
    if (end > reached) reached = end
  }
  return { idle, first: sorted[0][0], last: reached }
}

const ms = (ns) => Number(ns) / 1e6

/**
 * What was timed since the last take, and start again: { passes: { type: { count, ms, longestMs } },
 * idleMs, firstMs, lastMs (on the device's clock), dropped }, or null when nothing was.
 * Passes still being read back are not in it: takeGpuTimes() waits for them.
 */
export function takeGpuTimesNow() {
  if (!intervals.length && !dropped) return null
  const span = intervals.length ? idleBetween(intervals) : null
  const out = {
    passes: Object.fromEntries(
      [...passes].map(([type, p]) => [type, { count: p.count, ms: ms(p.ns), longestMs: ms(p.longest) }]),
    ),
    idleMs: span ? ms(span.idle) : 0,
    firstMs: span ? ms(span.first) : null,
    lastMs: span ? ms(span.last) : null,
    dropped,
  }
  passes = new Map()
  intervals = []
  dropped = 0
  return out
}

export async function takeGpuTimes() {
  while (reading.size) await Promise.all([...reading])
  return takeGpuTimesNow()
}
