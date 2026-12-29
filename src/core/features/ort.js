// Shared ONNX Runtime Web bootstrap for the learned-feature backends
// (SuperPoint detection, LightGlue matching). One place owns the runtime config
// and the lazy-init pattern, mirroring the `initPromise` that core/features/bruteforce.js
// uses for its wasm.
//
// Execution providers: WebGPU first, WASM fallback — ORT tries them in order per
// session, so a machine with no WebGPU adapter transparently runs on WASM.
//
// Threading: multi-threaded when the page is cross-origin isolated, else 1.
// Multi-threaded ORT wasm needs SharedArrayBuffer → COOP/COEP; vite.config.js
// sends COOP: same-origin + COEP: require-corp (every cross-origin load is CORS, the
// basemap tiles included), which Chromium, Firefox and Safari all isolate on, so all
// get threads (~3× on LightGlue CPU). An un-isolated page runs single-threaded.
// The production host must send the same two headers to get threads there.
//
// The ORT module is dynamic-imported so this file (and its importers) stay
// loadable under vitest's Node env; real inference is browser-only. Tests mock
// the InferenceSession — see TODO.md SP5.
//
// ORT's wasm runtime is served as a STATIC asset from public/ort/ (copied from
// node_modules/onnxruntime-web/dist). We point `wasmPaths` at that directory
// PREFIX so ORT fetches its own wasm by the exact filename its glue expects. This
// avoids the `?url` route, which handed the bundle a build it couldn't bind to
// ("ke.$b is not a function" — a wasm/glue version mismatch). Keep public/ort/ in
// sync with the onnxruntime-web version. Versioned paths also bypass older
// deployments that cached the unversioned loaders with a one-year lifetime.

import { requestGpuAdapter } from '../../workers/gpu/deviceAdapter.js'

let ortPromise = null

export function getOrt(onLog) {
  if (!ortPromise) {
    ortPromise = (async () => {
      const t = performance.now()
      const ort = await import('onnxruntime-web/webgpu')
      onLog?.(`ORT: module loaded in ${Math.round(performance.now() - t)} ms`)
      // Quiet the per-session "VerifyEachNodeIsAssignedToAnEp" warning — it's
      // expected (some SuperPoint/LightGlue ops have no WebGPU kernel and run on
      // the CPU EP), not an error. Keep genuine errors.
      ort.env.logLevel = 'error'
      const base = (import.meta.env && import.meta.env.BASE_URL) || '/'
      ort.env.wasm.wasmPaths = `${base}ort/${ort.env.versions.web}/`
      if (!globalThis.crossOriginIsolated) ort.env.wasm.numThreads = 1
      return ort
    })()
  }
  return ortPromise
}

// Decide the execution backend. ORT's WebGPU (JSEP) EP is only reliable on
// Chromium — on Safari, adapter acquisition succeeds but the EP then *hangs*
// inside session creation (WebGPU-in-worker + JSEP immaturity), and because it
// hangs rather than errors ORT never falls through to WASM. So we only offer
// WebGPU to ORT on Chromium (UA contains "Chrome/" — Chrome/Edge/Brave/Opera,
// but not Safari or Firefox) with a GPU behind an adapter; everyone else uses CPU
// WASM. A found GPU is kept; "none" is asked again as deviceAdapter.js allows.
let webgpu = false
async function findBackend() {
  const ua = globalThis.navigator?.userAgent || ''
  webgpu ||= /Chrome\//.test(ua) && !!(await requestGpuAdapter())
  return webgpu ? 'webgpu' : 'wasm'
}

// The two backends do not give the same numbers, so a run stays on the one it began with:
// a GPU that answers late serves the next run. This worker keeps its own answer for the
// run; the first answer any worker gave is the run's, and the page sends it with every
// later call (computeClient.js), so a worker that takes over in the middle follows it.
// One that finds no GPU for a run on the GPU goes on on the CPU, as after a failed GPU, and
// the run stays there: no photo or pair is lost, and the backend changes once.
let held = null // { runId, backend: Promise, warned } of the latest run
/**
 * @param {unknown} [runId]  names the run; without it the backend is looked up afresh
 * @param {'webgpu'|'wasm'} [runBackend]  what the run is on, once a worker has said it
 * @param {(msg: string, level?: string) => void} [onLog]
 * @returns {Promise<'webgpu'|'wasm'>}
 */
export async function resolveBackend(runId, runBackend, onLog) {
  if (runId === undefined) return findBackend()
  if (runBackend === 'wasm') return 'wasm'
  if (held?.runId !== runId) held = { runId, backend: findBackend() }
  const run = held
  const backend = await run.backend
  if (runBackend === 'webgpu' && backend === 'wasm' && !run.warned) {
    run.warned = true
    onLog?.('This run began on the GPU, which does not answer now: the rest of it runs on the CPU', 'warn')
  }
  return backend
}

/**
 * Create an InferenceSession from an ArrayBuffer / URL / Uint8Array. Uses WebGPU
 * only where it's reliable (see resolveBackend), else CPU WASM. Sessions are
 * heavy (LightGlue ≈45 MB) — callers cache and reuse them, not per call.
 *
 * @param {ArrayBuffer|Uint8Array|string} model
 * @param {import('onnxruntime-web').InferenceSession.SessionOptions} [opts]
 */
export async function createSession(model, opts = {}, onLog, backendOverride) {
  const ort = await getOrt(onLog)
  // `backendOverride` lets a caller pin a backend regardless of the machine —
  // e.g. LightGlue drives this to try 'webgpu' (when useGpu is enabled) or 'wasm', managing its
  // own GPU→CPU fallback in core/features/lightglue.js rather than trusting ORT's EP order.
  const backend = backendOverride || (await resolveBackend())
  onLog?.(`ORT: compiling wasm + creating session (${backend})…`)
  // A watchdog line so a hang here is visible and reportable — session creation
  // has no progress callback, and on a cold cache (or with DevTools open, which
  // slows Chrome's wasm compile a lot) it can take a while.
  const watchdog = setInterval(() => {
    onLog?.(
      `ORT: still creating session (${backend})… if this repeats for minutes, ` +
        'check the browser console (worker context) for errors; closing DevTools speeds up wasm compile',
    )
  }, 15000)
  const t = performance.now()
  try {
    const session = await ort.InferenceSession.create(model, {
      executionProviders: backend === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
      graphOptimizationLevel: 'all',
      // Suppress the per-session "VerifyEachNodeIsAssignedToAnEp" warning — it's
      // session-scoped (not covered by env.logLevel) and expected (shape ops run
      // on CPU by design). 3 = Error; genuine errors still surface.
      logSeverityLevel: 3,
      ...opts,
    })
    if (backend === 'webgpu') refuseEmptyAnswers(session)
    onLog?.(`ORT: session created in ${Math.round(performance.now() - t)} ms (${backend})`)
    return session
  } finally {
    clearInterval(watchdog)
  }
}

// A driver can cancel work of the GPU without an error (workers/gpu/workQueue.js), and the
// runtime then reads back what the buffers held: zeros, where they are new. No model here
// answers with nothing but zeros, so such a run fails as any other on the GPU, and its caller
// goes on as it does then. This does not see everything: not what an earlier run left in a
// buffer that is used again, not an answer that stays on the GPU, and not one of length 0. A
// model that lists what it found (LightGlue's matches, a detector's points) gives that when it
// found nothing, and probably also when its scores were never computed, and nothing in the
// answer tells the two apart.
function refuseEmptyAnswers(session) {
  const run = session.run.bind(session)
  session.run = async (...args) => {
    const results = await run(...args)
    const here = Object.values(results).filter((t) => t.location === undefined || t.location.startsWith('cpu'))
    // (`!Number(v)`: some outputs are BigInt)
    if (here.some((t) => t.data.length) && here.every((t) => t.data.every((v) => !Number(v))))
      throw new Error('the GPU gave an empty answer and reported no error (its driver may have cancelled the work)')
    return results
  }
}

/** A Tensor constructor accessor, for building model inputs. */
export async function tensor(type, data, dims) {
  const ort = await getOrt()
  return new ort.Tensor(type, data, dims)
}
