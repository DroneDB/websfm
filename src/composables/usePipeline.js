import { computed, ref } from 'vue'
// The pool's cancel for a run's Cancel button (computeClient.js stopRun: ends the run's jobs,
// or refuses its next one); `cancelRun` below is the button itself.
import { stopRun as cancelWorkers, resetRun, runCommitted } from '../workers/computeClient.js'
import { useModelsStore } from '../stores/useModelsStore.js'
import { useLog } from './useLog.js'
import { learnedDetector, lightGlueModelFor } from '../core/features/learnedDetectors.js'
import { flexGlueModelIds } from '../core/features/flexglue.js'
import { resolveBackend } from '../core/features/ort.js'
import { MATCH_DEFAULTS } from '../core/defaults.user.js'
import { FUSION_STEPS, SPARSE_STEPS } from '../core/runSteps.js'
import { isMsg, msg } from '../core/i18n/msg.js'
import { render } from '../core/i18n/index.js'
import { dialogRunTitle } from './useDialogBusy.js'
import { stepRunning, runLockTitle } from './useRunLock.js'
import { dropRunTime } from './useRunTimes.js'
import { lodWait } from '../stores/reconstruction/cloudLod.js'
import { createRunEstimate } from '../core/dronedb/capacityGateEstimate.js'
import { roughDuration } from '../core/runTimes.js'

// A progress label is a string or a message; a message is a new object on every report,
// so two are the same label when they say the same thing.
const sameLabel = (a, b) => a === b || (isMsg(a) && isMsg(b) && JSON.stringify(a) === JSON.stringify(b))

// images:           Ref<Array>    — current image list, used to count pending work
// detectAll:        function      — from useImagesStore
// matchAll:         function      — from useMatchesStore
// reconstruct:      function      — from useReconstructionStore
// computeDepthMaps:  function      — from useReconstructionStore (dense Stage A)
// densify:          function      — from useReconstructionStore (dense Stage B)
// guards:           object        — what a run is checked against before it starts
//                   (usePipelineHost createRunGuards); null ⇒ nothing is checked
// How often the displayed counters may change. Worker progress events arrive far
// faster than a user can read them (matchAll emits once per pair — thousands of
// events on a big set), and each reactive write is a re-render. Same coalescing
// rule as App.vue's queueGcpGuidesRefresh and ViewerImage's drawOverlay: ingest
// every event into a plain object, repaint on a frame boundary at a readable rate.
const DISPLAY_INTERVAL_MS = 100
// How long the bar rests at a filled 100% before the modal closes, so a run visibly
// completes instead of vanishing at 99%.
const COMPLETE_HOLD_MS = 350

export function usePipeline({
  images,
  detectAll,
  matchAll,
  reconstruct,
  computeDepthMaps,
  densify,
  generateDem,
  generateOrtho,
  generateMesh,
  editClouds,
  textureMesh,
  guards = null,
}) {
  const progressOpen = ref(false)
  // The run was started from a 3D tool's toolbox (Delete or Keep only of a selection):
  // the 3D view keeps that tool open through it, where any other run closes its tools.
  const progressFromTool = ref(false)
  const progressTitle = ref('')
  const progressCurrent = ref(0)
  const progressTotal = ref(0)
  const progressLabel = ref('')
  const progressUnit = ref('')
  // The stage's current phase, when it names one (fusion: 'plan', then 'fuse'). The
  // progress modal measures its rate afresh per phase: a phase given the wrong share of
  // the bar then only skews the estimate until the next phase begins.
  const progressPhase = ref('')
  // The run's steps (core/runSteps.js) and the ids that have reported, for the dialog's
  // step list; empty for a run of one step.
  const progressSteps = ref([])
  const progressSeen = ref([])
  let seenPhases = new Set()
  // Authoritative bar value, 0..1 and monotonic — NOT current/total. A stage whose
  // `total` grows mid-run (matchAll) or whose counter restarts per sub-run (SfM seed
  // retries / secondary models) would otherwise drive the bar backwards.
  const progressFraction = ref(0)
  // No meaningful count: render a moving indeterminate bar rather than a determinate
  // one frozen at 0% for minutes (the single-worker-call product ops).
  const progressIndeterminate = ref(false)
  const progressComplete = ref(false)
  const progressCancelling = ref(false)
  // Whole percent of the bar, written straight from `report` rather than on a frame:
  // frames stop in a hidden tab, and a hidden tab is when its title shows progress
  // (useRunAttention). At most 100 writes a run.
  const progressPercent = ref(0)
  // How the last run ended — { title, ok, cancelled, startedAt, endedAt } — for the
  // notification and the error toast once its modal has closed.
  const lastRun = ref(null)
  let runStartedAt = 0

  // The time left to the orthophoto, in a project with limits (capacityGateEstimate.js).
  const estimate = createRunEstimate()
  let estimating = false
  const progressEstimate = ref(null)
  const estimateNow = (done, fraction, phase) => estimate.report({ done, fraction, phase, now: Date.now() })
  // What the dialog shows: the run's label, or the wait for a point cloud's index, and
  // the estimate where there is one.
  const shownLabel = computed(() => {
    const wait = lodWait.value
    const label =
      wait && !progressCancelling.value ? msg('capacity.waitForIndex', { name: wait.name }) : progressLabel.value
    if (progressEstimate.value == null) return label
    const left = msg('capacity.estimate', { time: roughDuration(progressEstimate.value) })
    return label ? msg('capacity.labelled', { label, estimate: left }) : left
  })

  // Cancellation. Loop-based ops (detect/match) poll `aborted` between items;
  // single-call ops (reconstruct) register a hard-cancel via `cancelImpl`.
  const aborted = ref(false)
  let cancelImpl = null
  const shouldCancel = () => aborted.value

  // ── Ingestion (hot, non-reactive) ────────────────────────────────────────────
  // Every worker event lands here; only `flush` touches refs.
  let pendingProgress = { current: 0, total: 0, label: '', fraction: 0, phase: '' }
  let maxFraction = 0
  // Two handles, not one: the pacing timer and the frame callback are cancelled by
  // different functions, and clearing a rAF handle with clearTimeout silently does
  // nothing (they are separate id spaces).
  let flushTimer = null
  let flushFrame = null
  let lastFlush = 0

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

  function cancelScheduledFlush() {
    if (flushTimer != null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (flushFrame != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(flushFrame)
    flushFrame = null
  }

  function flush() {
    flushFrame = null
    lastFlush = nowMs()
    progressCurrent.value = pendingProgress.current
    progressTotal.value = pendingProgress.total
    progressFraction.value = pendingProgress.fraction
    // The label is the user's "it moved on" signal and changes rarely (per image or
    // per phase, not per pair), so it is never worth withholding for the timer.
    if (!sameLabel(progressLabel.value, pendingProgress.label)) progressLabel.value = pendingProgress.label
    if (progressPhase.value !== pendingProgress.phase) {
      progressPhase.value = pendingProgress.phase
      progressSeen.value = [...seenPhases]
    }
    if (estimating) progressEstimate.value = pendingProgress.estimate ?? null
  }

  function scheduleFlush() {
    if (flushTimer != null || flushFrame != null) return
    const wait = Math.max(0, DISPLAY_INTERVAL_MS - (nowMs() - lastFlush))
    // rAF coalesces to a frame boundary and idles in a hidden tab; the timeout paces
    // it to a readable rate. A hidden tab therefore stops repainting entirely, which
    // is why every run ends with an explicit flush before the modal closes.
    flushTimer = setTimeout(() => {
      flushTimer = null
      if (typeof requestAnimationFrame === 'function') flushFrame = requestAnimationFrame(flush)
      else flush()
    }, wait)
  }

  // The single progress sink for every stage. `fraction` overrides done/total as the
  // bar value (the SfM phase plan supplies one); otherwise it derives from the count.
  // `phase` (optional) names the part of the stage running now (progressPhase), and
  // `steps` (optional) declares the run's step list once it knows it (core/runSteps.js).
  function report(done, total, label, fraction, phase, steps) {
    if (Array.isArray(steps)) progressSteps.value = steps
    if (phase) seenPhases.add(phase)
    const raw = fraction != null ? fraction : total > 0 ? done / total : 0
    // Monotonic: a stage may legitimately re-count (per-phase totals, restarted
    // sub-runs), but the bar must never retreat — a reversal reads as a failure.
    if (raw > maxFraction) maxFraction = Math.min(1, raw)
    const percent = Math.floor(100 * maxFraction)
    if (percent !== progressPercent.value) progressPercent.value = percent
    // A stage that opened without a count (total 1) but then reports a real one —
    // ortho per scanline, mesh per multigrid layer, densify per map — becomes
    // determinate from here. DEM and cloud editing never do, and stay animated.
    if (progressIndeterminate.value && total > 1) progressIndeterminate.value = false
    pendingProgress = {
      current: done ?? 0,
      total: total ?? 0,
      label: label ?? '',
      fraction: maxFraction,
      phase: phase ?? pendingProgress.phase,
      ...(estimating ? { estimate: estimateNow(done ?? 0, maxFraction, phase) } : {}),
    }
    scheduleFlush()
  }

  // Learned backends need their ONNX weights, and useModelsStore raises a consent
  // modal for any that aren't cached. That prompt MUST be resolved before the
  // progress modal opens: the stores raise it from inside the run, where the
  // progress overlay already covers it — the user sees a bar at 0% and an
  // unreachable dialog. Cached weights resolve immediately, so this is a no-op on
  // every run but the first. The store-side guards stay (they cover the entry
  // points that never open a progress modal); this only fixes the ordering.
  async function ensureModels(ids) {
    return useModelsStore().ensureReady(ids)
  }

  function openProgress(
    title,
    total = 0,
    onCancel = null,
    { indeterminate = false, unit = '', steps = [], source = 'System', fromTool = false, timed = null } = {},
  ) {
    cancelScheduledFlush()
    resetRun()
    runSource = source
    progressFromTool.value = fromTool
    progressTitle.value = title
    progressSteps.value = steps
    progressSeen.value = []
    seenPhases = new Set()
    progressCurrent.value = 0
    progressTotal.value = total
    progressLabel.value = ''
    progressPhase.value = ''
    progressFraction.value = 0
    progressUnit.value = unit
    progressIndeterminate.value = indeterminate
    progressComplete.value = false
    progressCancelling.value = false
    progressPercent.value = 0
    runStartedAt = Date.now()
    maxFraction = 0
    lastFlush = 0
    pendingProgress = { current: 0, total, label: '', fraction: 0, phase: '' }
    estimating = !!(timed && guards?.limits())
    if (estimating) estimate.start(timed.step, { key: guards.projectId(), scale: timed.scale, now: Date.now() })
    progressEstimate.value = estimating ? estimateNow(0, 0) : null
    aborted.value = false
    cancelImpl = onCancel
    errorsAtStart = useLog().errorCount()
    progressOpen.value = true
    runLockTitle.value = title
    stepRunning.value = true
  }
  // The run that has the card, as openIfFree gave it out; null once it has closed.
  let current = null
  // The session's error-line count when the run started (finishRun).
  let errorsAtStart = 0
  // The console source of the running run (its opts.source).
  let runSource = 'System'

  // Land on a filled bar, hold briefly, then close. Without the hold the modal
  // disappears mid-fill and the run never visibly finishes; with it, 100% means
  // "done" exactly once per run (the modal itself caps in-flight progress at 99%).
  async function closeProgress(ok = true) {
    cancelScheduledFlush()
    resetRun()
    // The step is done and its result kept: an edit made while the full bar is still up
    // (an undo right after a filter) need not wait for the card to go.
    stepRunning.value = false
    current = null
    lastRun.value = {
      title: progressTitle.value,
      ok,
      cancelled: aborted.value,
      startedAt: runStartedAt,
      endedAt: Date.now(),
    }
    if (estimating) estimate.finish({ ok: ok && !aborted.value })
    estimating = false
    progressEstimate.value = null
    // A cancelled or failed run did not complete — don't reward it with a full bar.
    if (aborted.value || !ok) {
      progressOpen.value = false
      return
    }
    pendingProgress = { ...pendingProgress, fraction: 1 }
    maxFraction = 1
    flush()
    progressComplete.value = true
    await new Promise((resolve) => setTimeout(resolve, COMPLETE_HOLD_MS))
    progressOpen.value = false
  }

  // Invoked by the progress modal's Cancel button.
  function cancelRun() {
    // A run waiting for its model files has no progress window yet: end the question.
    useModelsStore().cancel()
    // The run is done and resetRun() has run: a Cancel in the 100 % hold would leave a
    // pending cancel that refuses the next job outside a run.
    if (!progressOpen.value || progressComplete.value) return
    // Past its point of no return (it is applying its result): it finishes, as it says.
    if (runCommitted()) {
      progressLabel.value = msg('progress.tooLate')
      useLog().log('Too late to cancel: the run is saving its result', 'info', runSource)
      return
    }
    aborted.value = true
    progressCancelling.value = true
    progressLabel.value = msg('progress.cancelling')
    cancelImpl?.()
  }

  const refused = (reason, cancelled = false) => ({ ok: false, cancelled, reason })

  // A step this computer cannot run is not started; the guard says why and, where the
  // user is there to answer, offers `rerun`. → the run's refusal, or null to go on.
  function blocked(step, settings, rerun) {
    const verdict = guards?.check(step, settings)
    if (!verdict) return null
    dropRunTime()
    return refused(guards.stop(step, verdict, rerun))
  }
  // An adjustment may first ask for what it needs (the accuracy of the GCPs); false: the
  // user gave the run up.
  async function mayAdjust() {
    if (await guards.confirmAdjust()) return true
    dropRunTime()
    return false
  }

  // The stage whose run the user just cancelled, or that ended `unfinished`, and that keeps a
  // journal (core/runJournal.js), so that Continue is offered at once (useStoppedRuns); taken by it.
  const stoppedStage = ref(null)
  async function stoppable(stage, run) {
    const result = await run()
    // `aborted`: the user's Cancel, not a refusal that reads as one.
    if ((result?.cancelled && aborted.value) || result?.unfinished) stoppedStage.value = stage
    return result
  }

  async function finishRun(ok = true, reason = '') {
    const cancelled = aborted.value
    // The stores catch their own failures and log them: a run that logged an error did
    // not (wholly) succeed, and its bar is not filled. (What the run returns is unchanged:
    // the workflow judges a block by its output, unless the run says `unchanged`: what
    // there was is still valid, so it rightly made nothing.)
    await closeProgress(ok && useLog().errorCount() <= errorsAtStart)
    return cancelled ? refused('Cancelled', true) : { ok, cancelled: false, ...(reason ? { reason } : {}) }
  }

  // Open the progress card unless another run holds it (or the workers, as a dialog's
  // own run does), which is refused with a log line under `opts.source`. The card counts
  // as held until it is gone, its full bar included (between two stages of a workflow).
  // → the run, or null when refused. Its report and close act on this run alone: after
  // its end they do nothing, so no caller can end or move the card of another run.
  function openIfFree(title, total, onCancel, opts = {}) {
    const running = progressOpen.value ? progressTitle.value : dialogRunTitle.value
    if (running) {
      useLog().log(
        `${render(title)}: not started while "${render(running)}" runs — wait for it, or cancel it`,
        'warn',
        opts.source,
      )
      return null
    }
    openProgress(title, total, onCancel, opts)
    const run = {
      report: (...args) => (current === run ? report(...args) : undefined),
      close: async (ok) => (current === run ? closeProgress(ok) : undefined),
      aborted,
    }
    current = run
    return run
  }

  // Open the progress modal, run `body`, and always close it again. Most store runs
  // catch their own errors, but some await before their `try` (a frame lookup, a
  // model read): a rejection there would skip finishRun, leave the modal open and
  // isBusy() true, and refuse open, switch and delete until a reload. `body` returns
  // the run's result (usually finishRun's); a throw becomes { ok: false } with the
  // message, logged (as a cancel when the user pressed Cancel) under the run's
  // console source (`opts.source`).
  async function withProgress(title, total, onCancel, opts, body) {
    // One run at a time: a second one (typed in the console, a double click) would take
    // over the first's progress card and its Cancel. Refused, as open and delete are.
    // A dialog's own run (Read text, Split panoramic strips) holds the workers just the same.
    if (!openIfFree(title, total, onCancel, opts)) return refused('Another run is in progress')
    try {
      return await body()
    } catch (err) {
      const message = String(err?.message ?? err)
      if (aborted.value) useLog().log(`${render(title)} cancelled`, 'info', opts.source)
      else useLog().log(`${render(title)} failed: ${message}`, 'error', opts.source)
      return finishRun(false, message)
    }
  }

  // `opts.resume`: continue a run a dead tab stopped (useStoppedRuns).
  async function runDetect(settings, opts = {}) {
    const only = settings.onlyIds?.length ? new Set(settings.onlyIds) : null
    const asked = only ? images.value.filter((img) => only.has(img.id)) : images.value
    if (asked.length === 0) {
      useLog().log('No photo to detect features in', 'warn', 'Detection')
      return refused('No photo to detect features in')
    }
    const pending = only || settings.overwrite ? asked : asked.filter((img) => img.kpStatus !== 'done')
    // A stopped run with nothing left still has to end.
    if (pending.length === 0 && !opts.resume) {
      useLog().log('Every image already has keypoints — nothing to detect in Append mode', 'info', 'Detection')
      return { ok: true, unchanged: true }
    }
    const no = blocked('detect', settings, (maxKeypoints) => runDetect({ ...settings, maxKeypoints }, opts))
    if (no) return no
    // Model consent BEFORE openProgress — see ensureModels.
    const learned = learnedDetector(settings.detector)
    if (learned && !(await ensureModels([learned.modelId]))) {
      return refused(`${learned.label} model download was cancelled`, true)
    }
    // Detection polls `aborted` between images, but ONE image can be a long
    // worker call (a learned detector on CPU WASM, or a tiled native-res run), so Cancel
    // also hard-terminates the pool — the in-flight detect rejects, detectOne
    // reverts that image, and the batch loop exits on the aborted flag.
    return stoppable('detect', () =>
      withProgress(
        msg('progress.title.detect'),
        pending.length,
        () => cancelWorkers('detection cancelled'),
        { unit: 'images', source: 'Detection' },
        async () => {
          // No per-image overlay callback: the keypoint overlay is a global toggle gated on
          // the image's own kpStatus, so it lights up reactively as each detection lands.
          await detectAll(settings, null, report, shouldCancel, opts)
          const ok = pending.every((img) => img.kpStatus === 'done' && (img.kpCount ?? 0) > 0)
          return finishRun(ok, ok ? '' : 'Feature detection failed for one or more images')
        },
      ),
    )
  }

  // `opts.resume`: continue a run a dead tab stopped (useStoppedRuns).
  async function runMatch(settings, opts = {}) {
    const ready = images.value.filter((img) => img.kpStatus === 'done' && (img.kpCount ?? 0) > 0)
    if (ready.length < 2) return refused('Matching requires at least two images with keypoints')
    const no = blocked('match', settings)
    if (no) return no
    // Model consent BEFORE openProgress — see ensureModels. Gated on the same
    // descriptor precondition useMatchesStore checks (LightGlue needs one
    // detector across all images): when it fails, matchAll must reach its own error first, so
    // the user isn't asked to download weights for a run that cannot start. That
    // store remains the authority — this is only about prompt ordering.
    const lg = settings.matcher === 'lightglue' ? lightGlueModelFor(ready) : null
    if (lg?.ok && !(await ensureModels([lg.modelId]))) return refused('LightGlue model download was cancelled', true)
    // FlexGlue: its image features model (supplied by the user) and the matcher of the
    // chosen depth, where this browser and computer can run it at all (matchAll says why when not).
    if (settings.matcher === 'flexglue' && (await resolveBackend()) === 'webgpu') {
      if (!(await ensureModels(flexGlueModelIds(settings.fgDepth ?? MATCH_DEFAULTS.fgDepth))))
        return refused('FlexGlue model download was cancelled', true)
    }
    // Matching polls `aborted` between pairs, but ONE pair can be a long,
    // uninterruptible worker call (LightGlue on CPU WASM, or a hung run), so
    // Cancel also hard-terminates the pool — the in-flight matchPair's worker
    // promise rejects, matchPair catches it and marks the pair, and the drain
    // loops exit on the aborted flag. Cost: worker 0 drops its cached ORT/LightGlue
    // session (~model reload next run); acceptable for an explicit user cancel.
    return stoppable('match', () =>
      withProgress(
        msg('progress.title.match'),
        0,
        () => cancelWorkers('matching cancelled'),
        { unit: 'pairs', source: 'Matching' },
        async () => {
          const run = await matchAll(images.value, settings, report, shouldCancel, opts)
          return { ...(await finishRun()), ...(run?.unfinished ? { unfinished: true } : {}) }
        },
      ),
    )
  }

  async function runReconstruct(settings) {
    const ready = images.value.filter((img) => img.kpStatus === 'done' && (img.kpCount ?? 0) > 0)
    if (ready.length < 2) return refused('Sparse reconstruction requires at least two images with keypoints')
    const no = blocked('sparse', settings)
    if (no) return no
    if (guards && !(await mayAdjust())) return refused('Cancelled', true)
    // Reconstruct is a single worker call — cancel by terminating the worker
    // (the store catches the resulting rejection and resets its status).
    return withProgress(
      msg('progress.title.sparse'),
      ready.length,
      () => cancelWorkers('reconstruction cancelled'),
      { steps: SPARSE_STEPS, source: 'Sparse' },
      async () => {
        await reconstruct(settings, report)
        return finishRun()
      },
    )
  }

  // Dense Stage A — Build Depth Maps (PatchMatch MVS). Single worker call; cancel
  // by terminating the worker (the store catches the rejection and resets status).
  // `opts.resume`: continue a stopped run (useStoppedRuns). `opts.confirmStart`: asked
  // before the maps start where there is something to tell (stores/reconstruction/
  // depthRun.js).
  async function runComputeDepthMaps(settings, opts = {}) {
    const no = blocked('depth', settings, (quality) =>
      runComputeDepthMaps({ ...settings, quality, maxDim: null }, opts),
    )
    if (no) return no
    return stoppable('depth', () =>
      withProgress(
        msg('progress.title.depth'),
        images.value.length,
        () => cancelWorkers('depth maps cancelled'),
        { unit: 'images', source: 'Dense', timed: { step: 'depth', scale: guards?.depthScale(settings) } },
        async () => {
          // The estimate of the steps to come goes by the detail the run chose.
          const onDetail = (quality) => {
            if (!estimating) return
            const scale = guards.depthScale({ ...settings, quality })
            estimate.start('depth', { key: guards.projectId(), scale, now: Date.now() })
          }
          const result = await computeDepthMaps(settings, report, { ...opts, onDetail })
          if (result?.declined) {
            await finishRun(false)
            return refused('Cancelled', true)
          }
          const done = await finishRun()
          return done.ok && result?.unchanged ? { ...done, unchanged: true } : done
        },
      ),
    )
  }

  // Dense Stage B — fuse the depth maps into the dense cloud.
  async function runDensify(settings) {
    const no = blocked('dense', settings)
    if (no) return no
    return withProgress(
      msg('progress.title.dense'),
      1,
      () => cancelWorkers('densify cancelled'),
      { indeterminate: true, unit: 'maps', steps: FUSION_STEPS, source: 'Dense', timed: { step: 'dense' } },
      async () => {
        const result = await densify(settings, report)
        const done = await finishRun()
        // Refused by the fusion's own memory plan: lower detail is what there is to offer.
        const reason = result?.refused ? guards?.stopMemory('dense') : null
        return reason ? refused(reason) : done
      },
    )
  }

  // Products — DEM (rasterise a height grid). Single worker call; cancel by
  // terminating the worker (the store catches the rejection and resets status).
  async function runGenerateDem(settings) {
    const no = blocked('dem', settings)
    if (no) return no
    return withProgress(
      msg('progress.title.dem'),
      1,
      () => cancelWorkers('DEM cancelled'),
      { indeterminate: true, source: 'Products', timed: { step: 'dem' } },
      async () => {
        await generateDem(settings, report)
        return finishRun()
      },
    )
  }

  // Products — orthophoto (reproject the DEM through the cached depth maps).
  async function runGenerateOrtho(settings) {
    const no = blocked('ortho', settings)
    if (no) return no
    return withProgress(
      msg('progress.title.ortho'),
      1,
      () => cancelWorkers('orthophoto cancelled'),
      { indeterminate: true, source: 'Products', timed: { step: 'ortho' } },
      async () => {
        await generateOrtho(settings, report)
        return finishRun()
      },
    )
  }

  // Products — mesh (screened Poisson over the dense cloud). Single worker call;
  // cancel by terminating the worker (the store catches the rejection).
  async function runGenerateMesh(settings) {
    const no = blocked('mesh', settings)
    if (no) return no
    return withProgress(
      msg('progress.title.mesh'),
      1,
      () => cancelWorkers('mesh cancelled'),
      { indeterminate: true, source: 'Products' },
      async () => {
        await generateMesh(settings, report)
        return finishRun()
      },
    )
  }

  // Tools — cloud editing (crop / filter / merge / 3D-viewer selection). Single worker call, same
  // cancel-by-terminate contract as the mesh run.
  // `opts.fromTool`: started from the 3D selection's toolbox, which stays open.
  async function runEditClouds(request, { fromTool = false } = {}) {
    // Each mode's title is progress.title.edit.<mode> (core/i18n).
    const EDIT_MODES = new Set([
      'crop',
      'filter',
      'merge',
      'mask',
      'classify',
      'normals',
      'classify-ground',
      'transform',
      'icp',
      'sparse',
      'optimize',
      'distance',
      'section',
      'mesh-clean',
      'mesh-smooth',
      'mesh-decimate',
      'mesh-crop',
      'mesh-sample',
    ])
    // Gradual selection and Optimize cameras adjust the sparse model again.
    if (guards && (request.mode === 'sparse' || request.mode === 'optimize')) {
      const no = blocked('sparse', request.settings)
      if (no) return no
      if (!(await mayAdjust())) return refused('Cancelled', true)
    }
    return withProgress(
      EDIT_MODES.has(request.mode) ? msg(`progress.title.edit.${request.mode}`) : msg('progress.title.editCloud'),
      1,
      () => cancelWorkers('cloud edit cancelled'),
      { indeterminate: true, source: 'Products', fromTool },
      async () => {
        // ok ⇔ the store committed a result (it returns null for a refusal, an empty
        // result, a superseded run or an error) — callers act on the outcome, not on
        // a status flag a no-op leaves at its previous value.
        const cloud = await editClouds(request, report)
        return finishRun(!!cloud)
      },
    )
  }

  // Tools — mesh texture (reconstruction/meshTexture.js). One worker call with real
  // progress (visibility, selection, bake); cancel by terminating the worker.
  async function runTextureMesh(request) {
    const no = blocked('texture', request.settings)
    if (no) return no
    return withProgress(
      msg('progress.title.texture'),
      100,
      () => cancelWorkers('texture cancelled'),
      { source: 'Products' },
      async () => {
        const cloud = await textureMesh(request, report)
        return finishRun(!!cloud)
      },
    )
  }

  return {
    progressOpen,
    progressFromTool,
    progressTitle,
    progressCurrent,
    progressTotal,
    progressLabel: shownLabel,
    progressUnit,
    progressPhase,
    progressSteps,
    progressSeen,
    progressFraction,
    progressIndeterminate,
    progressComplete,
    progressCancelling,
    progressPercent,
    lastRun,
    stoppedStage,
    cancelRun,
    runDetect,
    runMatch,
    runReconstruct,
    runComputeDepthMaps,
    runDensify,
    runGenerateDem,
    runGenerateOrtho,
    runGenerateMesh,
    runEditClouds,
    runTextureMesh,
    // The progress contract itself, for a long-running job that is not a pipeline
    // stage — undistorted-image export is minutes of work and must not run behind
    // a frozen UI with no bar. Exposed rather than reimplemented so there stays
    // exactly one place that clamps the fraction monotonically and lands on 100%
    // once (see ProgressModal's 99% cap).
    // `open` → the run ({ report, close, aborted }), or null (logged) while another run
    // holds the card, as withProgress does: the caller then does not start its job.
    progress: { open: openIfFree },
  }
}
