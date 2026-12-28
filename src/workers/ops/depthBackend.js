// Dense Stage A's backend: WebGPU or the CPU (WASM) for the depth maps, as the run asks
// (the page decides which: stores/reconstruction/depthChoice.js), made ready before the
// first map (the GPU shader compiled, or the CPU threads started), and left for the CPU
// when the GPU cannot go on. Moved from workers/ops/dense.js (R2).

import { startThreadPool } from '../../core/sfm/reconstruction.js'
import { isGpuAvailable, ensureDevice } from '../gpu/device.js'
import { withinLimit } from '../gpu/deviceAdapter.js'
import { adapterFields } from '../gpu/softwareAdapter.js'
import { computeDepthMapGPU, prepareDepthMapGPU } from '../gpu/depthMapGpu.js'
import { checkFirstPassSize, depthMapForImage, geomDepthMapForImage } from '../../core/dense/mvs.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { msg } from '../../core/i18n/msg.js'

// Devices whose matching cost on a first map was not the CPU's (a broken kernel or
// driver): their depth maps run on the CPU for the life of this worker.
export const gpuBroken = new WeakSet()

/** The threads each map on the CPU may use: the threaded build's pool, all cores but one. */
export const depthThreads = (settings) =>
  (settings.cpuDepthThreads ?? DENSE_TUNING.cpuDepthThreads)
    ? Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1)
    : 0

// A line about a failure of the GPU: the page logs it as one that a problem report lists.
export const fallback = (emit, text) => emit('fallback', [text, 'warn'])

// The rest of the run goes on on the CPU; the page is told once, with the cause, and with
// `returns` where the run goes back once the browser gives a GPU again (gpuIsBack).
export function leaveGpu(bk, cause, emit, returns = false) {
  bk.backend = undefined
  if (bk.left) return
  bk.left = cause
  bk.waits = returns
  emit('leftGpu', [cause, returns])
}

/** What the page is told of the device `state`: the GPU's name and its largest texture. */
export const gpuOf = (state) => ({
  maxTextureDim: state.limits?.maxTextureDimension2D ?? null,
  adapter: adapterFields(state.info),
})

// A run that waits for the GPU it lost asks the browser for one between its maps, here, where
// the device is: a message would wait behind maps that keep the worker busy for minutes each.
// It waits for the answer, which is an event, so that a GPU that is given costs no map; a
// refusal comes at once. It waits no longer than the limit of a request (deviceAdapter.js): a
// request that gets no answer holds up no run, the next boundary makes a new one, and an
// answer that comes after all is taken at the next boundary. A Cancel ends the worker, so it
// waits for none. → true once the browser gave a GPU, which the page is told: the pass ends.
export async function gpuIsBack(bk, emit) {
  if (!bk.waits) return false
  if (!bk.offered)
    await withinLimit(
      ensureDevice({ again: true }).then((state) => {
        bk.offered ??= state
      }),
    )
  const state = bk.offered
  if (!state || gpuBroken.has(state.device)) return false
  emit('gpuBack', [gpuOf(state)])
  return true
}

// The backend a run starts on, logged: `backend` the GPU depth-map function or undefined
// (the WASM default), `gpuDevice` the device a broken GPU is kept for, `limits` that device's,
// and what the run
// changes: `gpuFallbacks` (times it left the GPU), `left` (why the rest is on the CPU),
// `gpuMaps` (maps that started on the GPU and left it usable), `byGpu` (maps it computed).
// `leftGpu`: why an earlier pass of this run left the GPU, or null; the first map here is then
// timed for the page. `waits`: the run waits for the GPU it left (gpuIsBack).
export async function chooseDepthBackend(settings, emit, leftGpu = null, waits = false) {
  // `backend = undefined` ⇒ depthMapForImage uses its WASM default.
  const bk = {
    backend: undefined,
    gpuDevice: null,
    limits: null,
    gpuFallbacks: 0,
    gpuMaps: 0,
    byGpu: 0,
    left: leftGpu,
    waits,
    timed: false,
  }
  if (settings.useGpu) {
    const state = isGpuAvailable() ? await ensureDevice() : null
    if (state && gpuBroken.has(state.device)) {
      fallback(
        emit,
        "Depth maps: this GPU's matching cost differed from the CPU's earlier in this session — running on the CPU",
      )
      leaveGpu(bk, 'gpu-check', emit)
    } else if (state) {
      bk.backend = computeDepthMapGPU
      bk.gpuDevice = state.device
      bk.limits = state.limits
      const id = [
        ...new Set([state.info?.vendor, state.info?.architecture || state.info?.description].filter(Boolean)),
      ].join(' ')
      emit('log', [
        `Depth maps: backend = WebGPU${id ? ` (${id})` : ''}` +
          `${state.isFallback ? ' [software adapter]' : ''} — multi-source PatchMatch (experimental)`,
        'info',
        'Dense',
      ])
    } else {
      fallback(emit, 'Depth maps: GPU requested but no adapter — using WASM (CPU)')
      leaveGpu(bk, 'no-adapter', emit)
    }
  }
  if (!bk.backend) emit('log', ['Depth maps: backend = WASM (CPU)', 'info', 'Dense'])
  // The run's backend state; depthMapOnBackend updates it map by map.
  return bk
}

// Make the backend ready before the first map: compile the GPU shader and measure the
// browser's wait for finished GPU work, or start the CPU threads (`cpuThreads`; also
// when the shader does not compile). → false when the run must leave the GPU.
export async function warmUpDepthBackend({ backend, cpuThreads, total, emit }) {
  let shaderOk = true
  if (backend) {
    // Compile the GPU shader and measure the browser's fixed wait for finished GPU work
    // before the first map (depthMapGpu.js getPipeline), so neither counts as map time.
    // A shader that does not compile: the CPU.
    emit('progress', [0, total, msg('progress.label.preparingGpu'), 0])
    const t0 = performance.now()
    try {
      const { waitMs } = (await prepareDepthMapGPU()) ?? { waitMs: 0 }
      const secs = ((performance.now() - t0) / 1000).toFixed(1)
      emit('log', [
        `Depth maps: GPU shader ready in ${secs} s; the browser reports finished GPU work after ${waitMs.toFixed(1)} ms`,
        'info',
        'Dense',
      ])
    } catch (err) {
      fallback(emit, `Depth maps: the GPU shader did not compile (${err?.message ?? err}) — running on the CPU (WASM)`)
      shaderOk = false
    }
  }
  if ((!backend || !shaderOk) && cpuThreads) {
    // Start the pool before the first map, and say so: it takes seconds (each thread
    // instantiates the module), and the run otherwise sat at 0 % without a word. A pool
    // that does not start leaves one thread per map, many times slower: a warning.
    emit('progress', [0, total, msg('progress.label.cpuThreads'), 0])
    const t0 = performance.now()
    const threads = await startThreadPool(cpuThreads)
    const secs = ((performance.now() - t0) / 1000).toFixed(1)
    if (threads > 0) emit('log', [`Depth maps: ${threads} threads (started in ${secs} s)`, 'info', 'Dense'])
    else
      emit('log', [
        'Depth maps: the threaded build did not start here, so each map runs on one thread (much slower)',
        'warn',
        'Dense',
      ])
  }
  return shaderOk
}

// A GPU error on one map (an out-of-memory spike, a dropped submission): the map is
// computed again on the CPU and the next map tries the GPU again, so one hiccup does not
// put the rest of a long run on the CPU with Full still on (many times slower). Two errors
// in a row (a GPU that is gone) keep the rest of the run on the CPU. A lost device is one
// event of the run, numbered by `bk.losses`: a map that was under way when it was counted
// (`lossesBefore` below the number now) does not count it again, whatever its own error
// says. The verdict is only ever made worse: a map that was under way meanwhile does not
// put the run back on the GPU.
const GPU_ERRORS_IN_A_ROW = 2
function gpuErrorOn(bk, img, err, emit, lossesBefore) {
  bk.gpuFallbacks++
  if ((bk.losses ?? 0) === lossesBefore) {
    bk.gpuErrorsInRow = (bk.gpuErrorsInRow ?? 0) + 1
    if (err?.deviceLost) bk.losses = lossesBefore + 1
  }
  const retry = bk.gpuErrorsInRow < GPU_ERRORS_IN_A_ROW
  // The report's line names no photo; the console's debug line does.
  emit('log', [`Depth maps: ${img.name} computed again on the CPU`, 'debug', 'Dense'])
  fallback(
    emit,
    `Depth maps: GPU error on one map (${err?.message ?? err}) — this map on the CPU (WASM); ` +
      (retry
        ? 'the next tries the GPU again'
        : `${GPU_ERRORS_IN_A_ROW} maps in a row failed on the GPU, so the rest of the run stays on the CPU, which is slower`),
  )
  if (!retry) leaveGpu(bk, err?.deviceLost ? 'device-lost' : 'gpu-errors', emit)
}

// One depth map on the run's backend (`bk`, chooseDepthBackend), with its fallbacks: a
// GPU error computes it again on the CPU (gpuErrorOn), and a failed GPU check computes it
// again on the CPU and keeps the rest of the run there. `job` is the map: its frame and
// sources, the hooks for its log and progress, `settingsFor(backend)` its settings on
// either backend, and `geomInputs` (the geometric pass: its first-pass planes and the
// sources' depths). `lost(err)`: the device was lost, true when this map is computed again
// by what the run has from here (depthVram.js): a new device, within the lower limit of a new
// plan, which its settings then carry (`gpuPlan`), or the CPU. → { dm, imgMs, gpu } (`gpu`: the GPU computed it); `bk` carries what changed
// for the next map. The first map that ran wholly on the CPU of a run that left the GPU is
// timed for the page.
export async function depthMapOnBackend(bk, job) {
  const { k, img, ref, sources, sparsePos, settingsFor, logHooks, geomInputs, emit } = job
  const tImg = performance.now()
  const errorsBefore = bk.gpuFallbacks,
    lossesBefore = bk.losses ?? 0
  // The backend this map starts on: another map under way may change `bk.backend`.
  const gpuRan = bk.backend
  // Validate the GPU cost kernel against the CPU reference on the first image only.
  const hooks = { ...logHooks, validate: gpuRan && k === 0 }
  let ds = settingsFor(gpuRan)
  // Each call of the map on the GPU says which plan it was made in (depthMapGpu.js).
  const { gpuPlan } = ds
  const onGpu = gpuRan && ((gray, w, h, K, srcs, opts) => gpuRan(gray, w, h, K, srcs, { ...opts, plan: gpuPlan }))
  let dm
  let gpuFailed = false // this map failed on the GPU (gpuErrorOn)
  // Ends: each loss halves the limit or takes the run off the GPU.
  const again = (err) => !!err?.deviceLost && !!job.lost?.(err)
  if (geomInputs) {
    const { ph, srcDepth } = await geomInputs()
    // Before either kernel: planes of another size are no error of the GPU.
    if (ph) checkFirstPassSize(ref, sources, ph, srcDepth)
    try {
      dm = ph ? await geomDepthMapForImage(ref, sources, sparsePos, ph, srcDepth, ds, onGpu) : null
    } catch (err) {
      if (!gpuRan) throw err
      if (again(err)) return depthMapOnBackend(bk, job)
      gpuErrorOn(bk, img, err, emit, lossesBefore)
      gpuFailed = true
      ds = settingsFor(undefined)
      dm = await geomDepthMapForImage(ref, sources, sparsePos, ph, srcDepth, ds)
    }
  } else
    try {
      dm = await depthMapForImage(ref, sources, sparsePos, ds, onGpu, hooks)
    } catch (err) {
      if (!gpuRan) throw err
      if (again(err)) return depthMapOnBackend(bk, job)
      // A GPU failure mid-run must not abort the whole batch: this map again on the
      // CPU, and the next on the GPU again (gpuErrorOn).
      gpuErrorOn(bk, img, err, emit, lossesBefore)
      gpuFailed = true
      // Keep streaming the coarse-to-fine plan log on the retry (validate no
      // longer applies once we've dropped off the GPU path).
      ds = settingsFor(undefined)
      dm = await depthMapForImage(ref, sources, sparsePos, ds, undefined, {
        onLog: hooks.onLog,
        onProgress: hooks.onProgress,
      })
    }
  // The GPU check on the run's first map (depthMapForImage hooks.validate): a GPU whose
  // cost is not the Rust cost of the same planes (DENSE_TUNING.gpuCheckMax) computes
  // something else, a broken kernel or driver. This map again, the rest of the run and
  // later runs in this session on the CPU (gpuBroken).
  if (bk.backend && dm?.gpuCheck && !dm.gpuCheck.ok) {
    gpuFailed = true
    fallback(
      emit,
      `Depth maps: the GPU's matching cost differs from the CPU's on the first map ` +
        `(median ${dm.gpuCheck.median.toExponential(1)}) — this run continues on the CPU (WASM), which is slower`,
    )
    leaveGpu(bk, 'gpu-check', emit)
    bk.gpuFallbacks++
    if (bk.gpuDevice) gpuBroken.add(bk.gpuDevice)
    ds = settingsFor(bk.backend)
    dm = await depthMapForImage(ref, sources, sparsePos, ds, bk.backend, {
      onLog: hooks.onLog,
      onProgress: hooks.onProgress,
    })
  }
  // A map the GPU finished ends a run of GPU errors, unless one came while it ran.
  if (gpuRan && bk.backend && dm && !gpuFailed && bk.gpuFallbacks === errorsBefore) bk.gpuErrorsInRow = 0
  const imgMs = performance.now() - tImg
  if (gpuRan && bk.backend) bk.gpuMaps++
  const gpu = !!gpuRan && !gpuFailed && !!dm
  if (gpu) bk.byGpu = (bk.byGpu ?? 0) + 1
  if (bk.left && !bk.timed && !gpuRan && dm) {
    bk.timed = true
    // Units of depth-map work each second (core/dense/depthDecision.js).
    const units = ref.width * ref.height * sources.length * (geomInputs ? DENSE_TUNING.geomPassShare : 1)
    emit('cpuRate', [(1000 * units) / Math.max(imgMs, 1)])
  }
  return { dm, imgMs, gpu }
}
