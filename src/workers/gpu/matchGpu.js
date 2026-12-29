// WebGPU brute-force descriptor matcher — drop-in for core/features/bruteforce.js
// `matchDescriptors` (same `{ matches, count }` result). The GPU computes only the
// per-row/per-column top-2 (match.wgsl); the ratio test + mutual filter are
// core/features/nnSelect.js `selectMatches`, the same rule the WASM crate applies.
//
// Descriptor buffers are cached on the GPU per matching run, keyed by image uuid:
// exhaustive matching touches each image N−1 times, and re-uploading (and, before
// that, structured-cloning to the worker) ~1.3 MB per side per pair would cost more than
// the kernel. The cache and the kernel's working buffers share a byte budget; over it the
// cache drops what the run's pair list uses
// furthest ahead (core/features/descriptorCache.js `evictionVictim`; least recently used
// where no pair list says); a miss is reported back as `{ needs: [ids] }` so the caller
// resends — eviction can never corrupt a match. Calls with `id: null` use throw-away
// buffers.
//
// Stored SIFT (bytes) stays bytes on the GPU, 132 per keypoint with its norm, and its dot
// products are integers. Float descriptors (learned ones, an older project's SIFT) stay
// floats; so does a pair with one side of each.
//
// Concurrency: several calls may be in flight on this worker at once. Cached calls
// (and small subset-gate uploads within GPU_UPLOAD_CHUNK_BYTES) enter the synchronous
// resolve → encode → submit section without awaiting so they pipeline onto the GPU
// queue together; a call whose uncached descriptor upload would push live BAR1 staging
// past GPU_UPLOAD_CHUNK_BYTES drains the queue first and uploads in 4 MiB slices
// (upload.js). A call's parameters and readback are its own. The kernel's working buffers
// (row and column results, column partials) are one of each for the run: a call submits
// all its chunks and the copy of its results without an await, or has the GPU for itself where
// it waits between its chunks (workQueue.js). The queue runs submits in the order given and each
// dispatch sees the writes of the ones before it, so no call reads what another wrote.
//
// Two rules hold against a driver that ends work without a word (workQueue.js names one). The
// calls submit only as much as the GPU does in a few seconds; one that is longer runs alone,
// its chunks in portions. And each record carries the number of the call that computed it, and
// the first calls that read an image see by its marks whether its upload arrived (upload.js): a
// call with a record of another one, or an image that is not there, is tried once more, by
// itself, and then fails.
//
// Worker-only (touches navigator.gpu) — never import from core/*.

import { ensureDevice, lossDetailSoon } from './device.js'
import { GPU_UPLOAD_CHUNK_BYTES, releaseStage, uploadProof, writeBufferChunked } from './upload.js'
import { passTimer, takeGpuTimesNow } from './gpuTiming.js'
import { queueWait } from './queueWait.js'
import { createWorkQueue } from './workQueue.js'
import shaderSrc from './match.wgsl?raw'
import { S_SENTINEL, descriptorNorms, selectMatches } from '../../core/features/nnSelect.js'
import { SIFT_U8_SCALE, descriptorsAsFloat } from '../../core/features/siftDescriptors.js'
import { evictionVictim, pairPositions } from '../../core/features/descriptorCache.js'
import {
  GPU_LEFT_OUT,
  MATCH_MAC_PER_DISPATCH as MAC_PER_DISPATCH,
  MATCH_MIN_CACHE_BYTES as MIN_CACHE_BYTES,
  planMatchVram,
} from '../../core/vramPlan.js'
import { formatBytes } from '../../core/formatBytes.js'

// Kernel geometry — must agree with the constants in match.wgsl.
export const MATCH_GPU_GEOMETRY = Object.freeze({
  tileA: 64,
  tileB: 64,
  workgroup: '16×16',
  microTile: '4×4',
  kChunk: '4 vec4', // 16 floats or 64 bytes of a row
})
const KCHUNK = 16
// The first dispatch of a run, whose GPU may be any: a tenth of a second on a slow one.
const FIRST_MAC = 2 ** 30
const RECORD = 16 // bytes per vec4<u32> top-2 record
const UNIFORM_STRIDE = 256 // minUniformBufferOffsetAlignment upper bound
// The widest row whose byte distances the float kernel computes exactly as well: every
// sum of 128 products of two bytes, twice, is below 2²⁴.
const MAX_PACKED_DIM = 128
const INT_SENTINEL = 0x7fffffff // the byte kernel's SENT
const FAILED = Symbol('failed') // a first try that a GPU error ended
const UNPROVEN = Symbol('unproven') // a first try with records or images that never came to be
const OTHER_KERNEL = Symbol('other kernel') // a try that got its place for the kernel it does not run
let calls = 0 // the tries so far: the last one's number

// The element part of match.wgsl, one per way a row is held on the GPU. `norm` is the
// squared norm as normA / normB hold it: the bits of the float, or the integer.
const F32_ELEMENTS = `
alias Dot = f32;
alias Score = f32;
const SENT: Score = 0x1.fffffep+127f; // f32::MAX, the crate's sentinel
fn dot16(a: vec4<u32>, b: vec4<u32>) -> Dot { return dot(bitcast<vec4<f32>>(a), bitcast<vec4<f32>>(b)); }
fn score(norm: u32, d: Dot) -> Score { return bitcast<f32>(norm) - 2.0 * d; }
`
const U8_ELEMENTS = `
alias Dot = u32;
alias Score = i32;
const SENT: Score = 0x7fffffffi;
fn score(norm: u32, d: Dot) -> Score { return i32(norm) - 2i * i32(d); }
`
// The dot product of 16 packed bytes, by WGSL's packed_4x8_integer_dot_product, or by
// shifts in a browser without that language feature: the same integers.
const U8_DOT_PACKED = `
fn dot16(a: vec4<u32>, b: vec4<u32>) -> Dot {
  return dot4U8Packed(a.x, b.x) + dot4U8Packed(a.y, b.y) + dot4U8Packed(a.z, b.z) + dot4U8Packed(a.w, b.w);
}
`
const U8_DOT_SHIFT = `
fn dot16(a: vec4<u32>, b: vec4<u32>) -> Dot {
  let m = vec4<u32>(0xffu);
  var s = (a & m) * (b & m);
  s += ((a >> vec4<u32>(8u)) & m) * ((b >> vec4<u32>(8u)) & m);
  s += ((a >> vec4<u32>(16u)) & m) * ((b >> vec4<u32>(16u)) & m);
  s += (a >> vec4<u32>(24u)) * (b >> vec4<u32>(24u));
  return s.x + s.y + s.z + s.w;
}
`

/** The WGSL of one kernel: 'f32', 'u8' (packed dot product) or 'u8shift' (its fallback). */
export function matchShaderSource(kind) {
  if (kind === 'f32') return F32_ELEMENTS + shaderSrc
  return U8_ELEMENTS + (kind === 'u8' ? U8_DOT_PACKED : U8_DOT_SHIFT) + shaderSrc
}

const pipelineCache = new WeakMap()

const hasPackedDot = () => !!globalThis.navigator?.gpu?.wgslLanguageFeatures?.has('packed_4x8_integer_dot_product')

// { f32, u8 }, each { nn2, reduce }.
function getPipelines(device) {
  let cached = pipelineCache.get(device)
  if (cached) return cached
  const build = (kind) => {
    const module = device.createShaderModule({ code: matchShaderSource(kind) })
    return {
      nn2: device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'nn2Tile' } }),
      reduce: device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'colReduce' } }),
    }
  }
  cached = { f32: build('f32'), u8: build(hasPackedDot() ? 'u8' : 'u8shift') }
  pipelineCache.set(device, cached)
  return cached
}

// ── Per-run state (one run at a time per worker) ────────────────────────────

let run = null

function freshStats() {
  return {
    calls: 0,
    uploads: 0,
    uploadBytes: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
    retries: 0,
    unproven: 0,
    peakBytes: 0,
    gpuMs: 0,
    selectMs: 0,
  }
}

function adapterLabel(state) {
  const info = state.info ?? {}
  const id = [...new Set([info.vendor, info.architecture || info.description].filter(Boolean))].join(' ')
  return `${id || 'unknown adapter'}${state.isFallback ? ' [software adapter]' : ''}`
}

/**
 * Start a run: acquire the device, compile the pipelines (so a shader error
 * surfaces here, before any pair depends on it) and reset the cache.
 * The cache is what `cacheBudgetBytes` allows within the device's limits and `vramBytes`
 * (core/vramPlan.js planMatchVram) for the run's `largest` image ({ keypoints, dim,
 * packed }); where not even a pair fits, there is no run.
 * `again`: the run lost its device and asks for one now (device.js ensureDevice). `careful`: a
 * device was lost, or left work out, on this computer (workQueue.js).
 * @returns {Promise<{ok:true, adapter, budgetBytes, plannedBytes, geometry, macPerDispatch, limits} | {ok:false, cause, reason}>}
 */
export async function beginGpuMatchRun({
  runId,
  cacheBudgetBytes,
  vramBytes = null,
  largest = null,
  again = false,
  careful = false,
}) {
  const state = await ensureDevice({ again })
  if (!state) return { ok: false, cause: 'no-adapter', reason: 'no WebGPU adapter' }
  const { device } = state
  device.pushErrorScope('validation')
  getPipelines(device)
  const err = await device.popErrorScope()
  if (err) return { ok: false, cause: 'shader', reason: `shader/pipeline: ${err.message}` }
  const { waitMs } = await queueWait(device)
  if (run) releaseEntries(run)
  takeGpuTimesNow() // passes of an earlier job are not this run's
  const lim = device.limits
  const plan = planMatchVram({
    keypoints: 0,
    dim: 128,
    packed: true,
    ...largest,
    cacheBytes: cacheBudgetBytes,
    limits: { vramBytes, bufferBytes: lim.maxBufferSize, bindingBytes: lim.maxStorageBufferBindingSize },
  })
  if (!plan.gpu)
    return {
      ok: false,
      cause: 'too-small',
      reason:
        `a pair needs ${formatBytes(plan.bytes)} of GPU memory and a buffer of ${formatBytes(plan.bufferBytes)}, ` +
        'more than this GPU gives',
    }
  const budgetBytes = plan.items
  run = {
    runId,
    device,
    state,
    order: null,
    inFlight: new Set(), // the calls not yet answered, each { position } in the pair list
    entries: new Map(),
    bytes: 0,
    working: new Map(), // name → the one working buffer of that name
    workingBytes: 0,
    budgetBytes,
    stats: freshStats(),
    seq: 0,
    settledSeq: 0,
    stagedBytes: 0,
    gate: null,
    queue: createWorkQueue({ careful, waitMs }),
    sizes: new Map(), // each named image's { n, bytes }, by the last call that brought it
  }
  return {
    ok: true,
    adapter: adapterLabel(state),
    budgetBytes,
    plannedBytes: plan.bytes,
    bufferBytes: plan.bufferBytes,
    byteDot: hasPackedDot() ? 'dot4U8Packed' : 'shifts',
    geometry: MATCH_GPU_GEOMETRY,
    macPerDispatch: MAC_PER_DISPATCH,
    limits: {
      maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
      maxComputeWorkgroupStorageSize: lim.maxComputeWorkgroupStorageSize,
    },
  }
}

/** End a run: free every cached buffer, return the run's counters. */
export function endGpuMatchRun({ runId }) {
  if (!run || run.runId !== runId) return null
  const gpuTimes = takeGpuTimesNow() // each call waited for its own
  const stats = {
    ...run.stats,
    workingBytes: run.workingBytes, // they only grow: the run's peak
    cachedAtEnd: run.entries.size,
    ...(gpuTimes && { gpuTimes }),
  }
  releaseEntries(run)
  run = null
  return stats
}

function releaseEntries(r) {
  for (const e of r.entries.values()) destroyEntry(e)
  r.entries.clear()
  r.bytes = 0
  releaseWorking(r)
}

function releaseWorking(r) {
  for (const buf of r.working.values()) buf.destroy()
  r.working.clear()
  r.workingBytes = 0
  releaseStage(r.device)
}

// The run's working buffer of that name, made again where a pair needs a larger one (the
// work already submitted on the old one still runs).
function workingBuffer(r, name, size, usage) {
  const held = r.working.get(name)
  if (held?.size >= size) return held
  held?.destroy()
  r.workingBytes += size - (held?.size ?? 0)
  const buf = r.device.createBuffer({ size, usage })
  r.working.set(name, buf)
  return buf
}

// Drop cached entries until `incoming` bytes more fit what the working buffers leave of
// the budget, never one of `keep` (the pair at hand).
function makeRoom(r, incoming, { keep, nextUse }) {
  const room = Math.max(MIN_CACHE_BYTES, r.budgetBytes - r.workingBytes)
  while (r.bytes + incoming > room) {
    const victim = evictionVictim(r.entries, nextUse, (key) => keep.has(key))
    if (victim === undefined) return
    evict(r, victim)
    r.stats.evictions++
  }
}

function destroyEntry(e) {
  e.buf.destroy()
  e.normBuf.destroy()
}

// An entry's owner is its image: `<uuid>` itself, or `<uuid>@gate…`, the sample derived
// from it.
const ownerOf = (id) => id.split('@', 1)[0]

// The run's pair list (`indexPairs`, in the order the run takes the pairs), and each
// image's positions in it.
function pairOrder({ ids, pairs }) {
  return { index: new Map(ids.map((id, i) => [id, i])), pairs, uses: pairPositions(pairs) }
}

// The position of the pair of two images, found among the first one's pairs: at most one
// look per other image, and no table of every pair.
function positionOf({ index, pairs, uses }, a, b) {
  const i = index.get(a)
  const j = index.get(b)
  return uses.get(i)?.find((p) => pairs[2 * p] === j || pairs[2 * p + 1] === j)
}

// Where a call's pair stands in the list; undefined without a list, or for a pair that is
// not in it.
function pairPosition(order, idA, idB) {
  return order && idA != null && idB != null ? positionOf(order, ownerOf(idA), ownerOf(idB)) : undefined
}

// The position the uses are counted from: the lowest of the calls in flight, since calls
// overtake each other and a pair below the one at hand may still need its images.
function lowestPosition(r, own) {
  let low = own
  for (const { position } of r.inFlight) if (position < low) low = position
  return low
}

// When each image is next used from position `now` on; no position: unknown for all, which
// leaves the least recently used to go.
function nextUseFrom(order, now) {
  return (owner) => {
    const list = now === undefined ? undefined : order.uses.get(order.index.get(owner))
    if (!list) return Infinity
    let lo = 0,
      hi = list.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (list[mid] < now) lo = mid + 1
      else hi = mid
    }
    return list[lo] ?? Infinity
  }
}

const isPackable = (desc, dim) => desc instanceof Uint8Array && dim % 64 === 0 && dim <= MAX_PACKED_DIM

// Whether the pair goes through the byte kernel: both sides are stored bytes, as given
// now, as cached, or as the call that brings them says.
function isPackedPair(r, idA, descA, idB, descB, dim) {
  const bytes = (id, desc) =>
    desc ? isPackable(desc, dim) : (r.entries.get(id)?.packed ?? r.sizes.get(id)?.bytes ?? true)
  return bytes(idA, descA) && bytes(idB, descB)
}
const kernelOf = (packed) => (packed ? 'u8' : 'f32')

// The bytes one side's descriptors take on the GPU.
const sideBytes = (desc, dim, packed) => Math.floor(desc.length / dim) * dim * (packed ? 1 : 4)

// One image's descriptors and squared norms on the GPU. Packed: the stored bytes and
// their integer norms. Else floats, widened from stored bytes where the other side of the
// pair has floats. `norms` (for the ratio test) are the float norms either way. `marks`: of the
// uploads that no call has seen arrive yet.
function createEntry(r, stored, dim, packed) {
  const { device } = r
  const desc = packed ? stored : descriptorsAsFloat(stored)
  const n = Math.floor(desc.length / dim)
  const marks = []
  const upload = (data) => {
    const size = Math.max(RECORD, data.byteLength)
    const buf = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    if (data.byteLength) {
      const mark = writeBufferChunked(device, buf, data)
      marks.push(mark)
      r.seq += mark.count
      r.stagedBytes += data.byteLength
    }
    return { buf, size }
  }
  const { buf, size } = upload(desc.subarray(0, n * dim))
  // Exact from bytes too: a row's sum of squares is an integer below 2²⁴.
  const sums = descriptorNorms(desc, dim)
  const { buf: normBuf, size: normSize } = upload(packed ? Uint32Array.from(sums) : sums)
  const norms = packed ? sums.map((s) => s / SIFT_U8_SCALE ** 2) : sums
  return { buf, normBuf, norms, n, dim, packed, marks, bytes: size + normSize }
}

function isCached(r, id, dim, packed) {
  const e = id != null ? r.entries.get(id) : null
  return !!e && e.dim === dim && e.packed === packed
}

function willMiss(r, id, desc, dim, packed) {
  return !isCached(r, id, dim, packed) && !desc
}

function neededUploadBytes(r, idA, descA, idB, descB, dim) {
  const packed = isPackedPair(r, idA, descA, idB, descB, dim)
  if (willMiss(r, idA, descA, dim, packed) || willMiss(r, idB, descB, dim, packed)) return 0
  const bytes = (desc) => sideBytes(desc, dim, packed) + Math.floor(desc.length / dim) * 4
  let total = 0
  if (!isCached(r, idA, dim, packed) && descA) total += bytes(descA)
  if (!(idA != null && idB === idA && descA) && !isCached(r, idB, dim, packed) && descB) total += bytes(descB)
  return total
}

// Resolve one side to a GPU entry: cached (LRU touch), uploaded now (cached when it
// has an id), or a miss the caller must resend. Synchronous.
function resolveSide(r, id, desc, room) {
  const { dim, packed } = room
  if (id != null && r.entries.has(id)) {
    const e = r.entries.get(id)
    if (isCached(r, id, dim, packed)) {
      r.entries.delete(id)
      r.entries.set(id, e) // LRU touch
      r.stats.hits++
      return { entry: e, ephemeral: false }
    }
    evict(r, id) // re-detected at another width, or wanted in the other form
  }
  if (!desc) {
    r.stats.misses++
    return { miss: true }
  }
  const e = createEntry(r, desc, dim, packed)
  r.stats.uploads++
  r.stats.uploadBytes += e.bytes
  if (id == null) return { entry: e, ephemeral: true }
  makeRoom(r, e.bytes, room)
  r.entries.set(id, Object.assign(e, { owner: ownerOf(id), derived: ownerOf(id) !== id }))
  r.bytes += e.bytes
  r.stats.peakBytes = Math.max(r.stats.peakBytes, r.bytes)
  return { entry: e, ephemeral: false, fresh: true }
}

function evict(r, id) {
  const e = id != null ? r.entries.get(id) : null
  if (!e) return
  r.entries.delete(id)
  r.bytes -= e.bytes
  destroyEntry(e)
}

/**
 * Match one pair on the GPU.
 * @param {object} a
 * @param {string} a.runId
 * @param {string|null} a.idA, a.idB  cache keys (image uuids); null ⇒ throw-away buffers
 * @param {Float32Array|Uint8Array|null} a.descA, a.descB  required on a cache miss (uint8:
 *   stored RootSIFT)
 * @param {number} a.dim  descriptor width (128 SIFT / 256 SuperPoint)
 * @param {{ids: string[], pairs: Uint32Array}} [a.order]  the pair list the calls from this
 *   one on follow, for the cache (core/features/descriptorCache.js `indexPairs`); kept
 *   until another is sent
 * @returns {Promise<{needs:string[]} | {lost:string} | {matches, count, nA, nB, gpuMs, selectMs, chunks, at, waiting, unproven?}>}
 *   `lost`: the run's device was lost, with what the browser said of it. `at`: when this worker
 *   had the answer (its own clock, ms), and `waiting`: the full matches of byte descriptors
 *   that it had still to answer then. Both are of the GPU's side: a page that is held up
 *   does not stretch the one, and it runs the other down (stores/matching/gpuMatchRun.js).
 *   `unproven`: the GPU had left out work of this call, and did it when asked once more. A second
 *   time is an error with the code GPU_LEFT_OUT.
 */
export async function matchDescriptorsGpu(pair) {
  const { runId, idA, idB, order } = pair
  // Capture the run: a later begin/end must not redirect this call's bookkeeping.
  const r = run
  if (!r || r.runId !== runId) throw new Error('GPU match run not started (call beginGpuMatchRun)')
  if (order) {
    r.order = null // the old list goes before the new one is built
    r.order = pairOrder(order)
    // A new list is a new pass, whose samples have other sizes and keys.
    for (const [id, e] of r.entries) if (e.derived) evict(r, id)
  }
  for (const [id, desc] of [
    [idA, pair.descA],
    [idB, pair.descB],
  ])
    if (id != null && desc)
      r.sizes.set(id, { n: Math.floor(desc.length / pair.dim), bytes: isPackable(desc, pair.dim) })
  const full = idA != null && !idA.includes('@gate')
  const call = {
    position: pairPosition(r.order, idA, idB),
    fullBytes: full && isPackedPair(r, idA, pair.descA, idB, pair.descB, pair.dim),
  }
  r.inFlight.add(call)
  const answered = (res) => {
    if (!res.matches) return res // the descriptors are asked for
    const waiting = [...r.inFlight].filter((other) => other !== call && other.fullBytes).length
    return { ...res, at: performance.now(), waiting }
  }
  try {
    const res = await tryPair(r, call, pair, false)
    if (res !== FAILED && res !== UNPROVEN) return answered(res)
    // One failed allocation fails every pair encoded with that buffer before the error is
    // known, and a few errors in a row move the run to the CPU: each is tried once more, by
    // itself, so that nothing before it in the queue takes its time.
    if (res === FAILED) r.stats.retries++
    const again = await tryPair(r, call, pair, true)
    return answered(res === UNPROVEN ? { ...again, unproven: true } : again)
  } catch (err) {
    // A lost device is said as such: the router begins again on a new one.
    if (r.state?.lossInfo) return { lost: err?.message ?? String(err) }
    throw err
  } finally {
    r.inFlight.delete(call)
  }
}

// The multiply-adds of a pair. Its images' sizes are those of the calls that brought them,
// which may themselves still wait: the caller sends each image once.
const pairWork = (r, { idA, idB, descA, descB, dim }) => {
  const n = (id, desc) => (desc ? Math.floor(desc.length / dim) : (r.sizes.get(id)?.n ?? 0))
  return n(idA, descA) * n(idB, descB) * dim
}

// One try at a pair, once the queue has room for it. A GPU error ends a first try with FAILED,
// work that was left out with UNPROVEN; the last try throws instead.
async function tryPair(r, call, pair, last) {
  const { idA, idB, descA, descB, dim } = pair
  for (;;) {
    const kernel = kernelOf(isPackedPair(r, idA, descA, idB, descB, dim))
    const asked = r.queue.enter(pairWork(r, pair), { of: kernel, apart: last })
    const place = asked instanceof Promise ? await asked : asked
    let answered = false
    try {
      const res = await submitPair(r, call, pair, last, { ...place, kernel })
      answered = !!res.matches || res === UNPROVEN
      // What the cache holds of an image changed while the call waited: it asks again.
      if (res !== OTHER_KERNEL) return res
    } finally {
      place.leave(answered)
    }
  }
}

async function submitPair(r, call, { idA, idB, descA, descB, dim, ratioThreshold, crossCheck }, last, place) {
  if (run !== r) throw new Error('GPU match run ended (call beginGpuMatchRun)')
  if (!(dim > 0) || dim % KCHUNK !== 0) {
    throw new Error(`descriptor width ${dim} is not a multiple of ${KCHUNK} — GPU kernel needs it`)
  }
  const { device } = r
  const lim = device.limits
  const bindCap = Math.min(lim.maxStorageBufferBindingSize ?? Infinity, lim.maxBufferSize ?? Infinity)
  const asked = isPackedPair(r, idA, descA, idB, descB, dim)
  const pre = [descA, descB].map((d) => (d ? sideBytes(d, dim, asked) : 0))
  if (Math.max(...pre) > bindCap) {
    throw new Error(
      `descriptor buffer ${Math.round(Math.max(...pre) / 2 ** 20)} MB exceeds GPU binding limit ` +
        `${Math.round(bindCap / 2 ** 20)} MB`,
    )
  }

  // Wait behind any active upload drain, and drain the GPU queue ourselves before
  // uploading descriptors that would push live BAR1 staging past GPU_UPLOAD_CHUNK_BYTES
  // (upload.js): copies queued behind a running compute dispatch cannot release their
  // staging blocks until that dispatch finishes. Cached pairs (needed === 0) skip this.
  let needed = neededUploadBytes(r, idA, descA, idB, descB, dim)
  while (r.gate || (needed > 0 && needed + r.stagedBytes > GPU_UPLOAD_CHUNK_BYTES)) {
    if (r.gate) {
      await r.gate
      if (run !== r) throw new Error('GPU match run ended (call beginGpuMatchRun)')
      needed = neededUploadBytes(r, idA, descA, idB, descB, dim)
      continue
    }
    let releaseGate
    r.gate = new Promise((res) => (releaseGate = res))
    try {
      if (r.seq > r.settledSeq || r.stagedBytes > 0) {
        const targetSeq = r.seq
        await device.queue.onSubmittedWorkDone().catch(() => {})
        if (targetSeq > r.settledSeq) r.settledSeq = targetSeq
        if (r.settledSeq === r.seq) r.stagedBytes = 0
      }
    } finally {
      r.gate = null
      releaseGate()
    }
    if (run !== r) throw new Error('GPU match run ended (call beginGpuMatchRun)')
    break
  }

  // ── Synchronous section: resolve → allocate → encode → submit ─────────────
  // (But for a call that is alone, between its chunks: no other one is in here then.)
  const packed = isPackedPair(r, idA, descA, idB, descB, dim)
  const missA = willMiss(r, idA, descA, dim, packed)
  const missB = willMiss(r, idB, descB, dim, packed)
  if (missA || missB) {
    for (const [miss, id] of [
      [missA, idA],
      [missB, idB],
    ]) {
      if (miss) r.stats.misses++
      else if (isCached(r, id, dim, packed)) {
        const e = r.entries.get(id)
        r.entries.delete(id)
        r.entries.set(id, e)
        r.stats.hits++
      }
    }
    return { needs: [missA ? idA : null, missB ? idB : null].filter((x) => x != null) }
  }
  if (kernelOf(packed) !== place.kernel) return OTHER_KERNEL
  const keep = new Set([idA, idB].filter((x) => x != null))
  const side = { dim, packed, keep, nextUse: nextUseFrom(r.order, lowestPosition(r, call.position)) }
  const sa = resolveSide(r, idA, descA, side)
  const sb = resolveSide(r, idB, descB, side)
  const A = sa.entry
  const B = sb.entry
  const nA = A.n
  const nB = B.n
  const cleanupInputs = () => {
    for (const s of [sa, sb]) if (s.ephemeral) destroyEntry(s.entry)
  }
  if (!nA || !nB) {
    cleanupInputs()
    return { matches: [], count: 0, nA, nB, gpuMs: 0, selectMs: 0, chunks: 0 }
  }

  const doCols = !!crossCheck
  const rowVecs = dim / (packed ? 16 : 4) // vec4<u32> per row
  const totalBlocks = Math.ceil(nA / 64)
  const macPerBlock = 64 * nB * dim
  // The most row blocks of a dispatch. The column partials buffer is that × nB records: keep it
  // bindable. A slow GPU gets fewer at a time, in buffers of the same size.
  let mostBlocks = Math.min(
    totalBlocks,
    Math.floor(MAC_PER_DISPATCH / macPerBlock),
    lim.maxComputeWorkgroupsPerDimension ?? 65535,
  )
  if (doCols) mostBlocks = Math.min(mostBlocks, Math.floor(bindCap / (nB * RECORD)))
  mostBlocks = Math.max(1, mostBlocks)
  const blocksPerChunk = Math.max(
    1,
    Math.min(mostBlocks, Math.floor(r.queue.piece(FIRST_MAC, place.kernel) / macPerBlock)),
  )
  const nChunks = Math.ceil(totalBlocks / blocksPerChunk)

  const rowBytes = nA * RECORD
  const colBytes = doCols ? nB * RECORD : RECORD
  const partBytes = doCols ? mostBlocks * nB * RECORD : RECORD
  if (rowBytes > bindCap || partBytes > bindCap) {
    cleanupInputs()
    throw new Error(`top-2 buffers exceed GPU binding limit (${nA}×${nB} kp)`)
  }

  const { nn2, reduce } = getPipelines(device)[place.kernel]
  device.pushErrorScope('out-of-memory')
  device.pushErrorScope('validation')

  const S = GPUBufferUsage
  const rowOut = workingBuffer(r, 'rowOut', rowBytes, S.STORAGE | S.COPY_SRC)
  const colPart = workingBuffer(r, 'colPart', partBytes, S.STORAGE)
  const colOut = workingBuffer(r, 'colOut', colBytes, S.STORAGE | S.COPY_SRC)
  makeRoom(r, 0, side)
  const recordBytes = rowBytes + (doCols ? colBytes : 0)
  const proof = uploadProof(device, [...A.marks, ...B.marks])
  const readBytes = recordBytes + proof.bytes // the records, and behind them the uploads' marks
  const readBuf = device.createBuffer({ size: readBytes, usage: S.COPY_DST | S.MAP_READ })

  const own = ++calls // this try's number, in every record it computes
  // One Params record per chunk, each at its own 256-byte uniform offset.
  const params = new ArrayBuffer(nChunks * UNIFORM_STRIDE)
  const pv = new DataView(params)
  for (let c = 0; c < nChunks; c++) {
    const o = c * UNIFORM_STRIDE
    const rowBlock0 = c * blocksPerChunk
    pv.setUint32(o + 0, nA, true)
    pv.setUint32(o + 4, nB, true)
    pv.setUint32(o + 8, rowVecs, true)
    pv.setUint32(o + 12, rowBlock0, true)
    pv.setUint32(o + 16, Math.min(blocksPerChunk, totalBlocks - rowBlock0), true)
    pv.setUint32(o + 20, doCols ? 1 : 0, true)
    pv.setUint32(o + 24, c === 0 ? 1 : 0, true)
    pv.setUint32(o + 28, own, true)
  }
  const paramBuf = device.createBuffer({ size: params.byteLength, usage: S.UNIFORM | S.COPY_DST })
  device.queue.writeBuffer(paramBuf, 0, params)
  r.stagedBytes += params.byteLength

  // A subset-gate call matches per-image samples (`<uuid>@gate<size>`) or unnamed ones.
  const timer = passTimer(device)
  const passType = idA == null || idA.includes('@gate') ? 'match.gate' : 'match.full'
  const passTimes = []
  const t0 = performance.now()
  for (let c = 0; c < nChunks; c++) {
    const nBlocks = Math.min(blocksPerChunk, totalBlocks - c * blocksPerChunk)
    const p = { buffer: paramBuf, offset: c * UNIFORM_STRIDE, size: 32 }
    const bgTile = device.createBindGroup({
      layout: nn2.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: p },
        { binding: 1, resource: { buffer: A.buf } },
        { binding: 2, resource: { buffer: B.buf } },
        { binding: 3, resource: { buffer: A.normBuf } },
        { binding: 4, resource: { buffer: B.normBuf } },
        { binding: 5, resource: { buffer: rowOut } },
        { binding: 6, resource: { buffer: colPart } },
      ],
    })
    const enc = device.createCommandEncoder()
    const timed = timer?.begin(passType)
    const pass = enc.beginComputePass(timed?.descriptor)
    pass.setPipeline(nn2)
    pass.setBindGroup(0, bgTile)
    pass.dispatchWorkgroups(nBlocks)
    if (doCols) {
      const bgReduce = device.createBindGroup({
        layout: reduce.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: p },
          { binding: 6, resource: { buffer: colPart } },
          { binding: 7, resource: { buffer: colOut } },
        ],
      })
      pass.setPipeline(reduce)
      pass.setBindGroup(0, bgReduce)
      pass.dispatchWorkgroups(Math.ceil(nB / 64))
    }
    pass.end()
    timed?.resolve(enc)
    if (c === nChunks - 1) {
      enc.copyBufferToBuffer(rowOut, 0, readBuf, 0, rowBytes)
      if (doCols) enc.copyBufferToBuffer(colOut, 0, readBuf, rowBytes, colBytes)
      proof.copy(enc, readBuf, recordBytes)
    }
    // One submit per chunk: the watchdog bound is per submission on some drivers.
    device.queue.submit([enc.finish()])
    if (timed) passTimes.push(timed.read())
    r.seq++
    if (place.alone && c < nChunks - 1)
      await place.portion(nBlocks * macPerBlock, () => device.queue.onSubmittedWorkDone().catch(() => {}))
  }
  const callSeq = r.seq
  const valP = device.popErrorScope()
  const oomP = device.popErrorScope()
  // ── End of synchronous section ─────────────────────────────────────────────

  const destroyScratch = () => {
    for (const b of [paramBuf, readBuf]) b.destroy()
    cleanupInputs()
  }
  let gpuErr
  try {
    const [valErr, oomErr] = await Promise.all([valP, oomP])
    gpuErr = valErr || oomErr
  } catch (err) {
    gpuErr = err
  }
  if (gpuErr) {
    destroyScratch()
    // A failed upload or allocation may have left an invalid buffer: what this try made
    // goes, and the working buffers, so they are made again. After the last try both sides
    // go, rather than failing on the same broken one forever.
    if (last || sa.fresh) evict(r, idA)
    if (last || sb.fresh) evict(r, idB)
    releaseWorking(r)
    if (!last) return FAILED
    throw new Error(`GPU match failed: ${gpuErr.message ?? gpuErr}${await lossDetailSoon()}`)
  }
  try {
    await readBuf.mapAsync(GPUMapMode.READ)
  } catch (err) {
    destroyScratch()
    evict(r, idA)
    evict(r, idB)
    releaseWorking(r)
    throw new Error(`GPU match readback failed: ${err?.message ?? err}${await lossDetailSoon()}`, { cause: err })
  }
  if (callSeq > r.settledSeq) r.settledSeq = callSeq
  if (r.settledSeq === r.seq) r.stagedBytes = 0
  const gpuMs = performance.now() - t0
  if (passTimes.length) await Promise.all(passTimes)
  const raw = readBuf.getMappedRange().slice(0)
  readBuf.unmap()
  const normsA = A.norms
  const normsB = B.norms
  destroyScratch()

  const t1 = performance.now()
  const u = new Uint32Array(raw)
  // The records' scores as the float kernel states them: its floats, or the byte kernel's
  // integers × 2⁻¹⁸.
  const stated = packed ? new Int32Array(raw) : new Float32Array(raw)
  const score = packed ? (v) => (v === INT_SENTINEL ? S_SENTINEL : v / SIFT_U8_SCALE ** 2) : (v) => v
  let foreign = 0 // the records that this try did not compute
  const top2 = (n, rec0) => {
    const t = { best: new Uint32Array(n), s1: new Float32Array(n), s2: new Float32Array(n) }
    for (let i = 0; i < n; i++) {
      const o = (rec0 + i) * 4
      if (u[o + 3] !== own) foreign++
      t.best[i] = u[o]
      t.s1[i] = score(stated[o + 1])
      t.s2[i] = score(stated[o + 2])
    }
    return t
  }
  const rows = top2(nA, 0)
  const cols = doCols ? top2(nB, nA) : null
  // An image whose upload did not arrive goes, so that no call reads it again; the calls that
  // already did see that by its marks as this one does.
  const missing = new Set(proof.missing(u, recordBytes))
  for (const [id, e] of [
    [idA, A],
    [idB, B],
  ]) {
    if (!e.marks.some((mark) => missing.has(mark))) e.marks = []
    else if (r.entries.get(id) === e) evict(r, id)
  }
  if (foreign || missing.size) {
    r.stats.unproven++
    r.queue.beCareful()
    if (!last) return UNPROVEN
    const left = [
      foreign && `${foreign} of ${nA + (doCols ? nB : 0)} results`,
      missing.size && `${missing.size} uploads`,
    ].filter(Boolean)
    throw Object.assign(new Error(`the GPU left out work of a pair twice (${left.join(', ')})`), { code: GPU_LEFT_OUT })
  }
  const res = selectMatches({ rows, cols, normsA, normsB, ratioThreshold, crossCheck: doCols })
  const selectMs = performance.now() - t1

  r.stats.calls++
  r.stats.gpuMs += gpuMs
  r.stats.selectMs += selectMs
  return { ...res, nA, nB, gpuMs, selectMs, chunks: nChunks }
}
