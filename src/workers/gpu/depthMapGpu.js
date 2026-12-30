// WebGPU depth-map backend. Drop-in alternative to core/sfm/reconstruction.js's
// `computeDepthMap` (same args; returns { depth, cost, width, height, normals }),
// so the worker can pick GPU vs WASM per run with zero changes elsewhere.
//
// PHASE 2b: full multi-source PatchMatch (init → red-black sweeps → refine) with
// best-K cost aggregation, via patchmatch.wgsl. Sources are packed into one
// texture_2d_array (each in its own layer; valid (w,h) ≤ the common maxW×maxH) plus
// a per-source pose storage buffer. `normals` is returned so depthMapForImage can
// A/B the final cost against the CPU reference at the GPU's own (depth, normal).

import { ensureDevice, lossDetail, lossDetailSoon } from './device.js'
import { markedSubmit, releaseStage, uploadProof, writeBufferChunked, writeR8TextureLayerChunked } from './upload.js'
import { gpuTimeOf, queueWait } from './queueWait.js'
import { passTimer } from './gpuTiming.js'
import { refineScale } from '../../core/dense/refineSchedule.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { DEPTH_BAND_MARKS, GPU_LEFT_OUT } from '../../core/vramPlan.js'

// Learned GPU speed per device and kind of pass, in ms per workgroup (8×8 pixels) per
// source view: a row's cost grows with the image's width and its sources, so the unit
// carries over from a coarse pyramid level to the full one, and from map to map.
const workCost = new WeakMap() // GPUDevice → Map(mode → ms per workgroup per source)
import shaderSrc from './patchmatch.wgsl?raw'
import { maskTexels } from './maskTexels.js'
import { createPlaneCache } from './planeCache.js'

const pipelineCache = new WeakMap() // GPUDevice → Promise<{ pipeline, sampler }>
const needsDrain = new WeakSet() // GPUDevice whose previous map threw before settling its queue

// The shader is compiled once per device, asynchronously, and awaited before the first
// map, so its compile never counts as map time in the band timing below. With it, the
// browser's fixed wait for finished GPU work is measured (queueWait.js).
function getPipeline(device) {
  let cached = pipelineCache.get(device)
  if (cached) return cached
  const module = device.createShaderModule({ code: shaderSrc })
  const desc = { layout: 'auto', compute: { module, entryPoint: 'main' } }
  cached = (
    device.createComputePipelineAsync
      ? device.createComputePipelineAsync(desc)
      : Promise.resolve(device.createComputePipeline(desc))
  )
    // The queue answers after the GPU process has handled the pipeline, so the first wait
    // also covers a compile the promise above did not wait for.
    .then(async (pipeline) => {
      await device.queue.onSubmittedWorkDone()
      const wait = await queueWait(device)
      const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
      return { pipeline, sampler, wait }
    })
  // A failed compile is not cached: the run falls back to the CPU, and the next may retry.
  cached.catch(() => pipelineCache.delete(device))
  pipelineCache.set(device, cached)
  return cached
}

/**
 * Compile the depth-map shader on this worker's GPU before the first map.
 * @returns {Promise<{ waitMs: number } | null>} the browser's fixed wait for finished GPU
 *   work, in ms, or null without a GPU. Rejects when the shader does not compile.
 */
export async function prepareDepthMapGPU() {
  const state = await ensureDevice()
  if (!state) return null
  const { wait } = await getPipeline(state.device)
  return { waitMs: wait.measuredMs }
}

// The photos, their masks and (geometric pass) their depth planes, on the GPU between the
// calls of a run, so that each is uploaded once while it fits (planeCache.js).
const planes = createPlaneCache()

/** Keep a run's shared planes on the GPU, up to `bytes` (0: upload them in every call). */
export function keepSourcePlanes(bytes) {
  planes.start(bytes)
}

// The marks of the planes whose upload no map has seen arrive yet (upload.js).
const unseen = new WeakMap() // texture or buffer → its mark

function uploadGray(device, gray, w, h) {
  const tex = device.createTexture({
    size: [w, h],
    format: 'r8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
  })
  unseen.set(tex, writeR8TextureLayerChunked(device, tex, gray, w, h, 0))
  return tex
}

// A source mask as the kernel reads it (maskTexels.js, ~50 ms for a 1.2 MP mask), kept
// with the mask: a source serves the maps of several photos, and each map's passes.
const maskTexelCache = new WeakMap()

// A source without a mask: every tap inside its clear rectangle.
const NO_MASK = [0, 0, 0xffff, 0xffff]

let bands = 0 // the bands so far, of every map: the last one's number

// Where a band's number stands in its control block (patchmatch.wgsl Ctrl.band), in bytes.
const CTRL_BAND = 20

// Pack one Src struct (96 bytes, std430) at byte offset `o` of DataView `dv`; `clear`
// is the source's mask-free rectangle [x0, y0, x1, y1], 16 bits each (maskTexels.js).
function writeSrc(dv, o, s, clear = NO_MASK) {
  dv.setUint32(o + 0, s.w, true)
  dv.setUint32(o + 4, s.h, true)
  dv.setUint32(o + 8, (clear[0] & 0xffff) | ((clear[2] & 0xffff) << 16), true)
  dv.setUint32(o + 12, (clear[1] & 0xffff) | ((clear[3] & 0xffff) << 16), true)
  dv.setFloat32(o + 16, s.K.fx, true)
  dv.setFloat32(o + 20, s.K.fy, true)
  dv.setFloat32(o + 24, s.K.cx, true)
  dv.setFloat32(o + 28, s.K.cy, true)
  const R = s.R,
    t = s.t
  dv.setFloat32(o + 32, R[0][0], true)
  dv.setFloat32(o + 36, R[0][1], true)
  dv.setFloat32(o + 40, R[0][2], true)
  dv.setFloat32(o + 48, R[1][0], true)
  dv.setFloat32(o + 52, R[1][1], true)
  dv.setFloat32(o + 56, R[1][2], true)
  dv.setFloat32(o + 64, R[2][0], true)
  dv.setFloat32(o + 68, R[2][1], true)
  dv.setFloat32(o + 72, R[2][2], true)
  dv.setFloat32(o + 80, t[0], true)
  dv.setFloat32(o + 84, t[1], true)
  dv.setFloat32(o + 88, t[2], true)
}

// Calls submit their GPU work one at a time, in the order they were made: a run that works
// on two maps at once (workers/ops/dense.js) shares the device's error scopes and band
// timing. A call gives up its turn once all its work, the copy for the readback too, is
// submitted, so the next one's passes queue behind it while it reads back; `opts.onQueued`
// is told then. Not where the browser is slow to report finished work (Firefox): there the
// next call's uploads would be queued behind running passes, which its staging memory does
// not stand (upload.js), so the turn is kept to the end.
//
// A call that fails with another on the device, or with planes kept on it, is made once
// more alone: the other is waited for and the kept planes are given up first. So is a call of
// which the driver left out work, whatever was there: that may never come again, and a map on the
// CPU can take minutes. The run is told (watchRetries), and goes on with one map at a time and
// nothing kept, so that whatever failed cannot come back with every pair of maps.
//
// Not after a lost device: what a call holds was planned for that one (`opts.plan`, of
// workers/ops/depthVram.js), and the run plans the map again first. A plan belongs to the
// device that takes its first call, and any other refuses its calls, so none of a map under
// way at the loss reaches the new device as it was.
let gpuTurn = Promise.resolve()
const running = new Set() // the calls from their turn to their end: { shared, done }
let onRetry = null // the run's listener of calls made again

/** Tell `listener(error)` of each call that is made once more (null: nobody). */
export function watchRetries(listener) {
  onRetry = listener
}

export async function computeDepthMapGPU(refGray, refW, refH, refK, sources, opts = {}) {
  const args = [refGray, refW, refH, refK, sources, opts]
  try {
    return await inTurn(args, false)
  } catch (err) {
    if (!err?.tryAlone || err.deviceLost) throw err
    console.warn?.('depth maps: GPU error; trying the call once more, alone', err)
    onRetry?.(err)
    return inTurn(args, true)
  }
}

async function inTurn(args, alone) {
  const before = gpuTurn
  let release
  gpuTurn = new Promise((resolve) => (release = resolve))
  await before
  try {
    if (alone) {
      await Promise.allSettled([...running].map((c) => c.done))
      planes.start(0)
    }
    const call = { shared: running.size > 0, done: null }
    for (const other of running) other.shared = true
    running.add(call)
    // Give the turn up before the readback, which a call made alone does not.
    const toItself = alone || args[5].plan?.alone
    call.done = depthMapNow(...args, (waitMs) => !toItself && !waitMs && release())
    try {
      return await call.done
    } catch (err) {
      if (!alone && (call.shared || planes.bytes > 0 || err?.code === GPU_LEFT_OUT) && err instanceof Object)
        err.tryAlone = true
      throw err
    } finally {
      running.delete(call)
    }
  } finally {
    release()
  }
}

// The call itself, in its turn; `queuedAll(waitMs)` once all its GPU work is submitted.
async function depthMapNow(refGray, refW, refH, refK, sources, opts, queuedAll) {
  const state = await ensureDevice()
  const { plan } = opts
  // `loss`: of which device, for the count of losses (below).
  const lost = (text) => Object.assign(new Error(text), { deviceLost: true, loss: plan?.state?.lossInfo })
  // This backend runs only once a device was found, so none now means it was lost and
  // not acquired again. A throw, not null: null reads as "no depth range" and the map
  // would be skipped; an error computes it on the CPU (workers/ops/depthBackend.js).
  if (!state) throw lost(`the WebGPU device was lost and could not be acquired again${lossDetail()}`)
  if (plan && (plan.state ??= state) !== state) throw lost('the WebGPU device this map was planned for was lost')
  // Every buffer and texture the map makes is destroyed however the run ends: a failed
  // GPU run falls back to the CPU (workers/ops/dense.js), and its state and cost buffers
  // (20 bytes a pixel) would otherwise hold GPU memory until a garbage collection. An
  // error scope a pre-flight throw left open is popped too.
  const owned = []
  const scopes = { open: 0 }
  const onQueued = (waitMs) => {
    queuedAll(waitMs)
    opts.onQueued?.()
  }
  try {
    if (needsDrain.has(state.device)) {
      needsDrain.delete(state.device)
      await state.device.queue.onSubmittedWorkDone().catch(() => {})
    }
    planes.newCall(state.device)
    const own = (r) => (owned.push(r), r)
    const given = { ...opts, onQueued }
    return await depthMapOnDevice(state, own, scopes, refGray, refW, refH, refK, sources, given)
  } catch (err) {
    needsDrain.add(state.device)
    // Name why the browser dropped the device, when it did, in the error the log shows; it
    // can reject a readback before it says that the device is lost.
    const lost = await lossDetailSoon()
    // A new error, as a failed readback's DOMException does not let its message be changed.
    const said =
      lost && err instanceof Error && !err.message.includes('device lost')
        ? new Error(err.message + lost, { cause: err })
        : err
    // For the count of GPU errors (workers/ops/depthBackend.js): one loss is one error.
    // `loss`: which device, so that the calls under way on it are one loss (ops/depthVram.js).
    if (state.lossInfo && said instanceof Object) Object.assign(said, { deviceLost: true, loss: state.lossInfo })
    throw said
  } finally {
    for (const r of owned) r.destroy()
    releaseStage(state.device)
    for (; scopes.open > 0; scopes.open--) state.device.popErrorScope().catch(() => {})
  }
}

async function depthMapOnDevice(state, own, scopes, refGray, refW, refH, refK, sources, opts) {
  const { device } = state
  const npix = refW * refH
  if (npix === 0 || !sources.length) return null

  const {
    depthMin = 0,
    depthMax = 0,
    // The width of the far part of the range, where the surface is expected, when the search
    // also goes nearer (mvs.rs `depth_span`); 0 = the whole range.
    depthSpan = 0,
    seedDepth = null,
    window = 3,
    iterations = 3,
    bestK = 3,
    seed = 1,
    perturbStart = 1,
    // Bilateral-weighted NCC (mvs.rs Bilateral): σs px, σc grey levels; σc ≤ 0 = off.
    sigmaSpatial = 0,
    sigmaColor = 0,
    // 'acmh': adaptive checkerboard sampling + multi-hypothesis joint view selection
    // (patchmatch.wgsl acmhSweep); else best-K. PROTOTYPE, GPU only.
    viewSelection = 'bestk',
    // Step between window samples (mvs.rs Patch): 1 = every pixel, 2 = every other one.
    windowStep = 1,
    // A prior-assisted pass (mvs.rs prior_cost): the previous pass's normals and the ACMP
    // planar prior (4 per pixel: depth, normal) with its α, γ, σ_d, σ_n (radians).
    seedNormals = null,
    prior = null,
    priorAlpha = 0.18,
    priorGamma = 0.5,
    priorSigD = 1,
    priorSigN = 0.087,
    // The geometric pass (mvs.rs Geom): per source its first-pass depth plane (srcDepth[k],
    // its w×h), the term's weight and cap (px).
    srcDepth = null,
    geomWeight = 0,
    geomMax = 5,
    onQueued,
  } = opts
  const acmh = viewSelection === 'acmh'
  // Mirror mvs.rs's depth-range guards (dmin ≥ 1e-4, dmax ≥ dmin·1.001) so the GPU
  // and WASM backends init PatchMatch over the same interval — a zero/degenerate
  // range would otherwise make the two diverge (and trip the A/B validation).
  const dMin = Math.max(1e-4, depthMin)
  const dMax = Math.max(depthMax, dMin * 1.001)
  const range = Math.fround(dMax) - Math.fround(dMin) // of the values the kernel reads
  const radius = Math.min(5, Math.max(1, window)) // match mvs.rs radius cap (≤11×11)
  const iters = Math.max(1, iterations)
  const hasSeed = seedDepth && seedDepth.length >= npix
  const MAX_SRC = 16
  const srcList = sources.slice(0, MAX_SRC)
  const nSrc = srcList.length
  const maxW = Math.max(...srcList.map((s) => s.w))
  const maxH = Math.max(...srcList.map((s) => s.h))

  // Pre-flight the texture dimensions (device.js raised this to the adapter max).
  // The ref and every source upload as an r8unorm texture, so any side exceeding
  // maxTextureDimension2D fails opaquely in createTexture; a clear "lower maxDim"
  // message here lets the worker fall back to WASM knowingly.
  const texCap = device.limits.maxTextureDimension2D ?? Infinity
  const maxSide = Math.max(refW, refH, maxW, maxH)
  if (maxSide > texCap) {
    throw new Error(`image ${maxSide}px exceeds GPU texture limit ${texCap}px — lower maxDim (working resolution)`)
  }
  // The band timing allows for a wait of a millisecond or more (Firefox's 100 ms); a
  // shorter one (Chrome's 0.2 ms) is left out, and the bands run exactly as before.
  const { pipeline, sampler, wait } = await getPipeline(device)
  const { waitMs } = wait

  // Capture allocation/validation failures over the whole setup + first dispatch.
  // WebGPU surfaces these asynchronously (an oversized or invalid resource doesn't
  // throw at creation — it silently invalidates and later fails the readback with an
  // opaque "mapAsync was not successful"). Scoping them turns that into a specific
  // reason the worker can log before falling back to WASM. LIFO: validation pops first.
  device.pushErrorScope('out-of-memory')
  device.pushErrorScope('validation')
  scopes.open = 2

  // The submits that bring this map what it reads, and the planes among it that no map has
  // seen arrive yet: the map counts only when all of them did (below).
  const marks = [],
    firstRead = new Set()
  const reads = (plane) => {
    if (plane && unseen.has(plane)) {
      firstRead.add(plane)
      marks.push(unseen.get(plane))
    }
    return plane
  }
  // A plane's GPU texture from the cache, or null.
  const held = (plane, w, h) => reads(planes.get(plane, w * h, () => uploadGray(device, plane, w, h)))
  const refTex = held(refGray, refW, refH) ?? reads(own(uploadGray(device, refGray, refW, refH)))

  // ── Sources as a texture_2d_array: each in its own maxW×maxH layer ─────────
  const srcArrTex = own(
    device.createTexture({
      size: [maxW, maxH, nSrc],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    }),
  )
  // One source's plane into its layer: copied on the GPU when the cache holds it. Each
  // copy is submitted at once, before a later plane may push this one out of the cache.
  const toLayer = (array, plane, w, h, layer) => {
    const tex = held(plane, w, h)
    if (!tex) return marks.push(writeR8TextureLayerChunked(device, array, plane, w, h, layer))
    marks.push(
      markedSubmit(device, (encoder) =>
        encoder.copyTextureToTexture({ texture: tex }, { texture: array, origin: [0, 0, layer] }, [w, h, 1]),
      ),
    )
  }
  srcList.forEach((s, layer) => toLayer(srcArrTex, s.gray, s.w, s.h, layer))

  // ── Source exclusion masks (frame/fiducials), same layer layout ────────────
  // Always created (the shader binding is mandatory); layers for unmasked sources
  // stay zero. The 0/1 LUT is scaled to 0/255 so the shader's `> 0.5` test works
  // against the r8unorm-normalised texel.
  const srcMaskTex = own(
    device.createTexture({
      size: [maxW, maxH, nSrc],
      format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    }),
  )
  // Each layer holds the mask as the kernel reads it, one texel for the four a bilinear
  // sample weighs, and the source's mask-free rectangle goes in its Src (maskTexels.js).
  const clear = srcList.map(() => NO_MASK)
  srcList.forEach((s, layer) => {
    if (!s.mask) return
    let mt = maskTexelCache.get(s.mask)
    if (!mt) maskTexelCache.set(s.mask, (mt = maskTexels(s.mask, s.w, s.h)))
    const { texels, clear: rect } = mt
    clear[layer] = rect
    toLayer(srcMaskTex, texels, s.w, s.h, layer)
  })

  const bilOn = sigmaColor > 0 && sigmaSpatial > 0
  // ── Params uniform (80 bytes) ──────────────────────────────────────────────
  const hasSeedN = !!(seedNormals && seedNormals.length >= npix * 3)
  const hasPrior = !!(prior && prior.length >= npix * 4)
  const geomOn = geomWeight > 0 && Array.isArray(srcDepth) && srcDepth.length >= nSrc
  const pbuf = new ArrayBuffer(128)
  const pv = new DataView(pbuf)
  pv.setUint32(0, refW, true)
  pv.setUint32(4, refH, true)
  pv.setInt32(8, radius, true)
  pv.setUint32(12, hasSeed ? 1 : 0, true)
  pv.setFloat32(16, refK.fx, true)
  pv.setFloat32(20, refK.fy, true)
  pv.setFloat32(24, refK.cx, true)
  pv.setFloat32(28, refK.cy, true)
  pv.setFloat32(32, dMin, true)
  pv.setFloat32(36, dMax, true)
  pv.setUint32(40, seed >>> 0, true)
  pv.setUint32(44, iters, true)
  pv.setUint32(48, nSrc, true)
  pv.setUint32(52, Math.max(1, bestK), true)
  pv.setUint32(56, maxW, true)
  pv.setUint32(60, maxH, true)
  pv.setFloat32(64, bilOn ? 0.5 / (sigmaSpatial * sigmaSpatial) : 0, true)
  pv.setFloat32(68, bilOn ? 0.5 / (sigmaColor * sigmaColor) : 0, true)
  pv.setUint32(72, bilOn ? 1 : 0, true)
  pv.setUint32(76, acmh ? 1 : 0, true)
  pv.setInt32(80, Math.max(1, windowStep | 0), true)
  pv.setUint32(84, hasSeedN ? 1 : 0, true)
  pv.setUint32(88, hasPrior ? 1 : 0, true)
  pv.setUint32(92, srcList.some((s) => s.mask) ? 1 : 0, true)
  pv.setFloat32(96, priorAlpha, true)
  pv.setFloat32(100, priorGamma, true)
  pv.setFloat32(104, 0.5 / Math.max(1e-30, priorSigD * priorSigD), true)
  pv.setFloat32(108, 0.5 / Math.max(1e-30, priorSigN * priorSigN), true)
  pv.setFloat32(112, geomOn ? geomWeight : 0, true)
  pv.setFloat32(116, geomMax, true)
  pv.setFloat32(120, depthSpan > 0 ? Math.min(depthSpan, range) : range, true)
  const paramsBuf = own(device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }))
  const storageOf = (arr) => {
    const b = own(
      device.createBuffer({
        size: Math.max(16, arr.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }),
    )
    marks.push(writeBufferChunked(device, b, arr))
    return b
  }
  const seedNBuf = storageOf(hasSeedN ? seedNormals : new Float32Array(4))
  const priorBuf = storageOf(hasPrior ? prior : new Float32Array(4))
  // The sources' first-pass depths, one maxW×maxH layer each (the srcArrTex layout): a
  // source without one, and every row's rest, stay zero.
  const layer = maxW * maxH
  const depthBytes = geomOn ? 4 * layer * nSrc : 16
  if (geomOn) {
    const cap = Math.min(device.limits.maxStorageBufferBindingSize ?? Infinity, device.limits.maxBufferSize ?? Infinity)
    if (depthBytes > cap) {
      throw new Error(
        `source depth planes ${Math.round(depthBytes / 2 ** 20)} MB exceed the GPU limit ` +
          `${Math.round(cap / 2 ** 20)} MB — lower maxDim or the source count`,
      )
    }
  }
  const srcDepthBuf = own(
    device.createBuffer({ size: depthBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }),
  )
  if (geomOn)
    srcList.forEach((s, l) => {
      const d = srcDepth[l]
      if (!d) return
      const upload = () => {
        const b = device.createBuffer({
          size: 4 * s.w * s.h,
          usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        })
        unseen.set(b, writeBufferChunked(device, b, d.subarray(0, s.w * s.h)))
        return b
      }
      const plane = reads(planes.get(d, 4 * s.w * s.h, upload))
      // Whole where its rows are the layer's, else row by row.
      const rows = s.w === maxW ? 1 : s.h
      const rowPx = s.w === maxW ? s.w * s.h : s.w
      if (!plane) {
        // One upload of the source's rows as the layer holds them (a write a row would be
        // hundreds of submissions for a tile's crops).
        let held = d.subarray(0, s.w * s.h)
        if (rows > 1) {
          held = new Float32Array(maxW * s.h)
          for (let y = 0; y < rows; y++) held.set(d.subarray(y * s.w, (y + 1) * s.w), y * maxW)
        }
        marks.push(writeBufferChunked(device, srcDepthBuf, held, 4 * l * layer))
        return
      }
      const copy = (encoder) => {
        for (let y = 0; y < rows; y++)
          encoder.copyBufferToBuffer(plane, 4 * y * rowPx, srcDepthBuf, 4 * (l * layer + y * maxW), 4 * rowPx)
      }
      marks.push(markedSubmit(device, copy))
    })
  // With a mark too: nothing that a band leaves behind says that it read them.
  marks.push(writeBufferChunked(device, paramsBuf, pbuf))

  // ── Per-source pose storage buffer (array<Src>, 96 bytes each) ─────────────
  const sbuf = new ArrayBuffer(96 * nSrc)
  const sv = new DataView(sbuf)
  srcList.forEach((s, idx) => writeSrc(sv, idx * 96, s, clear[idx]))
  const srcBuf = own(device.createBuffer({ size: 96 * nSrc, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }))
  marks.push(writeBufferChunked(device, srcBuf, sbuf))

  // ── Control uniform (32 bytes), rewritten before each dispatch ─────────────
  const ctrlBuf = own(
    device.createBuffer({
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    }),
  )
  // Each band's number goes into its control block, and from there, after its pass and in the
  // same submit, into its place here: a band that the driver cancelled (workQueue.js) leaves
  // no mark, and nothing else tells. No number comes twice, as the memory of this buffer may be
  // that of an earlier map's. The marks of the last DEPTH_BAND_MARKS bands are kept.
  const markBuf = own(
    device.createBuffer({ size: DEPTH_BAND_MARKS * 4, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST }),
  )
  const firstBand = bands + 1
  const placeOf = (band) => (band - firstBand) % DEPTH_BAND_MARKS
  // `scale` = the sweep's refinement scale (refineSchedule.js), the value mvs.rs
  // derives from the same perturbStart and iteration; `rowOffset` the band's first row.
  const writeCtrl = (mode, parity, iter, rowOffset = 0) => {
    const b = new ArrayBuffer(32)
    const d = new DataView(b)
    d.setUint32(0, mode, true)
    d.setUint32(4, parity, true)
    d.setUint32(8, iter, true)
    d.setFloat32(12, refineScale(perturbStart, iter), true)
    d.setUint32(16, rowOffset, true)
    d.setUint32(CTRL_BAND, ++bands, true)
    device.queue.writeBuffer(ctrlBuf, 0, b)
  }

  // ── Seed (storage, read-only); dummy when absent ───────────────────────────
  const seedArr = hasSeed ? seedDepth : new Float32Array(1)
  const seedBuf = own(
    device.createBuffer({
      size: Math.max(4, seedArr.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    }),
  )
  marks.push(writeBufferChunked(device, seedBuf, seedArr))

  // ── Persistent state (depth+normal as vec4) + cost ─────────────────────────
  const stateBytes = npix * 16
  const costBytes = npix * 4

  // Pre-flight the largest allocation against the device limits. The state buffer
  // (npix×16) is bound as storage AND copied for readback, so it must fit both
  // maxStorageBufferBindingSize and maxBufferSize. Failing here with a clear
  // message beats a cryptic "map async was not successful" once the oversized
  // buffer turns invalid — the worker catches this and falls back to WASM.
  const lim = device.limits
  const cap = Math.min(lim.maxStorageBufferBindingSize ?? Infinity, lim.maxBufferSize ?? Infinity)
  if (stateBytes > cap) {
    const mb = (n) => Math.round(n / (1024 * 1024))
    throw new Error(
      `depth buffer ${mb(stateBytes)} MB (${refW}×${refH}) exceeds GPU limit ${mb(cap)} MB — lower maxDim`,
    )
  }

  const stateBuf = own(
    device.createBuffer({ size: stateBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }),
  )
  // ACMH's per-pixel temporal view prior (patchmatch.wgsl selView); a dummy otherwise.
  const selViewBuf = own(device.createBuffer({ size: acmh ? npix * 4 : 4, usage: GPUBufferUsage.STORAGE }))
  const costBuf = own(device.createBuffer({ size: costBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }))

  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: paramsBuf } },
      { binding: 1, resource: refTex.createView() },
      { binding: 2, resource: sampler },
      { binding: 3, resource: { buffer: seedBuf } },
      { binding: 4, resource: { buffer: stateBuf } },
      { binding: 5, resource: { buffer: costBuf } },
      { binding: 6, resource: { buffer: srcBuf } },
      { binding: 7, resource: srcArrTex.createView({ dimension: '2d-array' }) },
      { binding: 8, resource: { buffer: ctrlBuf } },
      { binding: 9, resource: srcMaskTex.createView({ dimension: '2d-array' }) },
      { binding: 10, resource: { buffer: selViewBuf } },
      { binding: 11, resource: { buffer: seedNBuf } },
      { binding: 12, resource: { buffer: priorBuf } },
      { binding: 13, resource: { buffer: srcDepthBuf } },
    ],
  })

  const gx = Math.ceil(refW / 8),
    gxSweep = Math.ceil(Math.ceil(refW / 2) / 8),
    gy = Math.ceil(refH / 8)
  // A pass goes out in bands of workgroup rows, timed: the next band is sized to take
  // DENSE_TUNING.gpuBandMs, and the queue is waited on once that much work is in it. A
  // dedicated GPU soon runs whole passes, several before a wait; a slow integrated one
  // gets short commands, and the screen (which it also draws) and the OS's GPU watchdog
  // get their turn between them. The speed is learned per device and pass kind.
  const costs = workCost.get(device) ?? new Map()
  workCost.set(device, costs)
  // One workgroup row's work in the cost unit: its workgroups times the sources it reads.
  const rowUnits = gx * Math.max(1, nSrc)
  // A measurement run's pass types: depth.<first|prior|geom>.<init|sweep|final>.
  const timer = passTimer(device)
  const run = geomOn ? 'geom' : hasPrior ? 'prior' : 'first'
  const targetMs = DENSE_TUNING.gpuBandMs
  // Work queued before a wait: a band's worth, or four times the browser's fixed wait
  // where that is longer (Firefox's 100 ms), in bands of targetMs each, so the wait is
  // paid once per 400 ms of work instead of once per band.
  const queueMs = Math.max(targetMs, DENSE_TUNING.gpuWaitsPerQueue * waitMs)
  // The work submitted since the last wait: its rows per kind of pass, and its start.
  let batch = new Map(),
    batchRows = 0,
    batchStart = 0,
    queuedMs = 0
  // Learn the speeds from a batch that took `elapsed` ms to finish. The GPU's own time
  // is the elapsed time less the browser's fixed wait, which a batch pays however small
  // it is. Counted as work, it made Firefox's bands ever shorter (one row, a 100 ms wait
  // each: about 1,100 waits and 2 minutes a map).
  const learn = (elapsed) => {
    const gpuMs = gpuTimeOf(elapsed, waitMs)
    // A moving estimate: one slow batch (a busy screen) does not halve the next band.
    const blend = (mode, perUnit) => {
      const known = costs.get(mode)
      costs.set(mode, known ? 0.5 * known + 0.5 * perUnit : perUnit)
    }
    if (batch.size === 1) {
      const [[mode, rows]] = batch
      blend(mode, gpuMs / (rows * rowUnits))
    } else {
      // Several kinds of pass, each of known speed (a kind of unknown speed is waited on
      // alone): every one is scaled by what the batch took against what it predicted.
      let predicted = 0
      for (const [mode, rows] of batch) predicted += costs.get(mode) * rows * rowUnits
      const ratio = gpuMs / predicted
      for (const mode of batch.keys()) blend(mode, costs.get(mode) * ratio)
    }
    batch = new Map()
    batchRows = 0
    queuedMs = 0
  }
  const settle = async () => {
    if (!batchRows) return
    await device.queue.onSubmittedWorkDone()
    learn(performance.now() - batchStart)
  }
  // `closing`: the call's last pass. Its last band is not waited on: the readback's map
  // waits for the queue, and the copy is queued behind the band without a gap.
  const runPass = async (mode, parity, iter, closing = false) => {
    // A kind of pass of unknown speed is timed alone; a known one joins the batch, so a
    // map pays the browser's wait once per queue of work, not once per kind of pass
    // (each a 100 ms timer in Firefox).
    if (!costs.has(mode)) await settle()
    for (let row = 0; row < gy;) {
      const known = costs.get(mode)
      const perRow = known ? known * rowUnits : null
      // Unknown speed: an eighth of the image first, so even the first command is short.
      const rows = Math.max(1, Math.min(gy - row, perRow ? Math.floor(targetMs / perRow) : Math.ceil(gy / 8)))
      writeCtrl(mode, parity, iter, row * 8)
      const enc = device.createCommandEncoder()
      const timed = timer?.begin(`depth.${run}.${['init', 'sweep', 'final'][mode]}`)
      const pass = enc.beginComputePass(timed?.descriptor)
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      // A sweep runs one checkerboard colour: half the columns (patchmatch.wgsl main).
      pass.dispatchWorkgroups(mode === 1 ? gxSweep : gx, rows)
      pass.end()
      timed?.resolve(enc)
      enc.copyBufferToBuffer(ctrlBuf, CTRL_BAND, markBuf, placeOf(bands) * 4, 4)
      if (!batchRows) batchStart = performance.now()
      device.queue.submit([enc.finish()])
      timed?.read()
      batchRows += rows
      batch.set(mode, (batch.get(mode) ?? 0) + rows)
      queuedMs += perRow ? perRow * rows : Infinity
      if (queuedMs >= queueMs && !(closing && row + rows >= gy)) await settle()
      row += rows
    }
  }

  // Init, then iterations × {parity 0, parity 1}. Each writeCtrl is ordered before
  // its dispatch's submit, so the GPU runs them in sequence on the queue.
  await runPass(0, 0, 0)

  // Resolve the error scopes now that every resource exists and the init pass has
  // been submitted. Throwing here (worker → WASM fallback) beats an opaque readback
  // failure later, and names the actual cause.
  let valErr, oomErr
  try {
    scopes.open--
    valErr = await device.popErrorScope()
    scopes.open--
    oomErr = await device.popErrorScope()
  } catch (err) {
    const lost = state.lossInfo
    const detail = lost
      ? `device lost (${lost.reason || 'unknown'}${lost.message ? `: ${lost.message}` : ''})`
      : 'device state unavailable (the browser dropped the WebGPU instance while resolving an error scope)'
    throw new Error(`GPU depth-map setup failed: ${err?.message || err}; ${detail}`, { cause: err })
  }
  const gpuErr = valErr || oomErr
  if (gpuErr) {
    const lost = state.lossInfo
    const suffix = lost ? `; device lost (${lost.reason || 'unknown'}${lost.message ? `: ${lost.message}` : ''})` : ''
    throw new Error(`GPU depth-map setup failed: ${gpuErr.message}${suffix}`)
  }

  const final = acmh || hasPrior || geomOn
  for (let it = 0; it < iters; it++) {
    await runPass(1, 0, it)
    await runPass(1, 1, it, !final && it === iters - 1)
  }

  if (final) await runPass(2, 0, 0, true)

  // ── Readback ───────────────────────────────────────────────────────────────
  // Its map waits for the queue, so the last batch is timed by it rather than by one
  // more wait of its own.
  const stateRead = own(
    device.createBuffer({ size: stateBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
  )
  // The costs, and behind them the marks of the bands and of what the map was given.
  const lastBand = bands
  const bandBytes = 4 * Math.min(DEPTH_BAND_MARKS, lastBand - firstBand + 1)
  const proof = uploadProof(device, marks)
  const costRead = own(
    device.createBuffer({
      size: costBytes + bandBytes + proof.bytes,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    }),
  )
  const enc = device.createCommandEncoder()
  enc.copyBufferToBuffer(markBuf, 0, costRead, costBytes, bandBytes)
  proof.copy(enc, costRead, costBytes + bandBytes)
  enc.copyBufferToBuffer(stateBuf, 0, stateRead, 0, stateBytes)
  enc.copyBufferToBuffer(costBuf, 0, costRead, 0, costBytes)
  device.queue.submit([enc.finish()])
  onQueued?.(waitMs)

  await Promise.all([stateRead.mapAsync(GPUMapMode.READ), costRead.mapAsync(GPUMapMode.READ)])
  if (batchRows) learn(performance.now() - batchStart)
  const costRange = costRead.getMappedRange()
  const words = new Uint32Array(costRange)
  let whole = !proof.missing(words, costBytes + bandBytes).length
  for (let band = lastBand; band > lastBand - bandBytes / 4; band--)
    whole &&= words[costBytes / 4 + placeOf(band)] === band
  // (What this map kept for others goes too, before the call is made again: `inTurn`.)
  if (!whole)
    throw Object.assign(
      new Error('the GPU left out a part of a depth map and reported no error (its driver may have cancelled it)'),
      { code: GPU_LEFT_OUT },
    )
  for (const plane of firstRead) unseen.delete(plane)
  // Unpacked straight from the mapped state ([d,nx,ny,nz]×npix), without a copy of it
  // (16 bytes a pixel more at the peak), then unmapped.
  const stateArr = new Float32Array(stateRead.getMappedRange())
  const cost = new Float32Array(costRange.slice(0, costBytes))
  const depth = new Float32Array(npix)
  const normals = new Float32Array(npix * 3)
  for (let i = 0; i < npix; i++) {
    depth[i] = stateArr[i * 4]
    normals[i * 3] = stateArr[i * 4 + 1]
    normals[i * 3 + 1] = stateArr[i * 4 + 2]
    normals[i * 3 + 2] = stateArr[i * 4 + 3]
  }
  stateRead.unmap()
  costRead.unmap()

  return { depth, cost, width: refW, height: refH, normals }
}
