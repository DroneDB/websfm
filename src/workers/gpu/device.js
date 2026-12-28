// WebGPU device lifecycle for the compute worker. Lazy singleton that mirrors the
// wasm init pattern (`siftReady ??= initSift()`): the first caller acquires an
// adapter + device, everyone after reuses it. Worker-only — this touches
// `navigator.gpu`, so it must never be imported from `core/*` (which stays
// pure/DOM-free). Returns null whenever GPU is unavailable so callers can fall
// back to the WASM path.

import { RETRY_AFTER_MS, requestGpuAdapter, withinLimit } from './deviceAdapter.js'
import { gpuMeasurement } from './gpuTiming.js'
import { isSoftwareRenderer } from './softwareAdapter.js'

let devicePromise = null
// The browser's reason for the last device it lost ({ reason, message }), kept after the
// device itself is dropped, so a later error can say why the GPU went away.
let lastLoss = null

let lossWaiters = []

// Limits below the adapter's that a device is asked for, to test a small GPU on a large
// one ({ maxBufferSize, maxStorageBufferBindingSize }); null: the adapter's own. A browser
// gives no limit under WebGPU's default (256 MiB a buffer, 128 MiB a binding).
let caps = null

/** Set the artificial limits: a device made with others is given up. */
export function setDeviceCaps(next) {
  if (JSON.stringify(next ?? null) === JSON.stringify(caps)) return
  caps = next ?? null
  const old = devicePromise
  devicePromise = null
  live = null
  old?.then((state) => state?.device.destroy?.())
}

/** "; device lost (<reason>: <message>)" for an error message, or '' if none was lost. */
export function lossDetail() {
  if (!lastLoss) return ''
  return `; device lost (${lastLoss.reason || 'unknown'}${lastLoss.message ? `: ${lastLoss.message}` : ''})`
}

/**
 * lossDetail() once the browser has said why, waiting up to `ms`: a failed readback can
 * reject before the device's `lost` promise settles.
 */
export async function lossDetailSoon(ms = 250) {
  if (!lastLoss) await new Promise((done) => (lossWaiters.push(done), setTimeout(done, ms)))
  return lossDetail()
}

// Cheap synchronous probe — is the WebGPU API even present?
export function isGpuAvailable() {
  return typeof navigator !== 'undefined' && !!navigator.gpu
}

// Resolve to { device, adapter, info, limits } or null. Cached; safe to call per
// depth-map run. On device loss the cache is dropped so the next call re-inits
// (or, if the GPU is gone for good, falls back to WASM).
// A failed acquisition (no adapter, the device refused) is tried again once
// RETRY_AFTER_MS has passed: the GPU may come back (its process restarting after a loss),
// and a worker lives for the session. Not on every call, so a machine without a usable
// GPU does not ask for an adapter per image. When an adapter is asked for, and that a
// software one is none, is deviceAdapter.js; `allowSoftware` (a check on a software GPU)
// counts only for the call that acquires the device, which later calls share.
//
// `again` is an acquisition after a lost device: every one of a worker that lost one, and
// those that a run which lost one elsewhere says so (a new worker knows of no loss). It asks
// now, with one request and no hold-off, and answers "no adapter" when the limit of a request
// has passed: nothing of such a run may wait on the browser for ever. The next call makes a
// new request. A device that comes after all is the realm's from then, or is destroyed where
// the realm holds a live one by then.
let hadLoss = false
let live = null // the device in hand
let failedAt = 0
export function ensureDevice({ now = Date.now, allowSoftware = false, again = false } = {}) {
  if (!isGpuAvailable()) return Promise.resolve(null)
  again ||= hadLoss
  if (devicePromise && failedAt && (again || now() - failedAt >= RETRY_AFTER_MS)) devicePromise = null
  if (!devicePromise) {
    failedAt = 0
    const asked = (devicePromise = initDevice({ now, allowSoftware, again }).then((state) => {
      if (!state) {
        if (devicePromise === asked) failedAt = now()
        return null
      }
      if (live) {
        state.device.destroy?.()
        return live
      }
      live = state
      devicePromise = asked
      failedAt = 0
      return state
    }))
  }
  if (!again) return devicePromise
  const asked = devicePromise
  const late = Symbol('late')
  return withinLimit(asked, late).then((state) => {
    if (state !== late) return state
    if (devicePromise === asked) devicePromise = null
    return null
  })
}

async function initDevice(options) {
  try {
    const request = () => requestGpuAdapter(options)
    let adapter = await request()
    if (!adapter) return null

    // Ask for the adapter's *maximum* buffer limits. The defaults (128 MiB
    // storage-binding / 256 MiB buffer) are tiny next to what discrete/Apple GPUs
    // actually support (often multiple GB), and depth-map state scales with
    // pixels (npix×16 B) — at maxDim≈5000 the state buffer alone is ~380 MB and
    // would blow the default cap. Requesting up to `adapter.limits` is always
    // valid (those values are the supported maxima).
    // maxTextureDimension2D joins the buffer limits: the depth-map backend uploads
    // each image as an r8unorm texture, so a working raster wider/taller than the
    // (default 8192) texture cap fails in createTexture. Raise it to the adapter max
    // so large film scans work, and let computeDepthMapGPU pre-flight against it.
    const requiredLimits = {}
    for (const k of ['maxBufferSize', 'maxStorageBufferBindingSize', 'maxTextureDimension2D']) {
      const v = adapter.limits?.[k]
      if (typeof v === 'number') requiredLimits[k] = Math.min(v, caps?.[k] ?? v)
    }
    // A measurement run times its passes (gpuTiming.js). A device refused with that
    // feature is asked for again without it, from a new adapter.
    let device = null
    if (gpuMeasurement() && adapter.features?.has('timestamp-query')) {
      try {
        device = await adapter.requestDevice({ requiredLimits, requiredFeatures: ['timestamp-query'] })
      } catch (err) {
        console.warn?.('WebGPU device refused with timestamp-query; asking without it', err)
        adapter = await request()
        if (!adapter) return null
      }
    }
    device ??= await adapter.requestDevice({ requiredLimits })
    lastLoss = null // a new device: an earlier loss no longer explains its errors

    // Drop the cached promise if this device is lost, so ensureDevice() re-inits.
    // (Ignore the 'destroyed' reason — that's our own teardown, not a failure.)
    const state = {
      device,
      adapter,
      info: {},
      limits: device.limits,
      isFallback: isSoftwareRenderer(adapter),
      lossInfo: null,
    }
    device.lost.then((info) => {
      state.lossInfo = info ?? { reason: 'unknown', message: 'WebGPU device lost without details' }
      if (live === state) live = null
      if (info?.reason !== 'destroyed') {
        hadLoss = true
        lastLoss = state.lossInfo
        for (const done of lossWaiters.splice(0)) done()
      }
      if (info?.reason !== 'destroyed') devicePromise = null
    })

    // Adapter identity (vendor/architecture) for the diagnostic log. The API has
    // moved from requestAdapterInfo() to a plain `.info` getter; support both.
    let info = {}
    try {
      info = adapter.info ?? (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : {})
    } catch {
      /* info is best-effort */
    }

    state.info = info
    return state
  } catch (err) {
    // Keep acquisition failures inspectable by callers in browser logs. There is no
    // device to cache here, so the public contract remains null → CPU fallback.
    console.warn?.('WebGPU device acquisition failed', err)
    // Any failure (no adapter, device request rejected) → treat as "no GPU".
    return null
  }
}
