// Dense Stage A — Build Depth Maps (reconstruction/dense.js): the depth run over the
// worker pool, its frames and cameras, and the filter over saved maps.
//
// Moved verbatim from the store: everything it shares comes in by name.

import { msg, userError } from '../../core/i18n/msg.js'
import { CPU, GPU, REASONS } from '../../core/computeDecision.js'
import { render } from '../../core/i18n/index.js'
import { toRaw } from 'vue'
import { depthMapSteps, progressShare } from '../../core/runSteps.js'
import { photoSourceOf } from '../../utils/image.js'
import { isImageEnabled } from '../../core/imageEnabled.js'
import { maskKeyOf } from '../../core/maskKey.js'
import { expectsFilmFrame, makeFrameModelResolver } from '../../core/sfm/displayFrame.js'
import { rollingShutterWarps } from '../../core/sfm/rollingShutter.js'
import {
  qualityToMaxDim,
  nativeLongSide,
  holdToTextureLimit,
  depthRunViews,
  searchedDepths,
  depthMapSettings,
  depthStepDownText,
  filterConfig,
  filterSettings,
  autoMinConsistent,
  logFilterCache,
  logFilterTotals,
  emptyFilterTotals,
} from '../../core/dense/mvs.js'
import {
  fillApplies,
  fillPlan,
  fillNeighbours,
  emptyFillCounts,
  addFillCounts,
  logFlatFill,
} from '../../core/dense/flatFill.js'
import { isFiducialCalibrated } from '../../core/sfm/fiducialModel.js'
import { packSparseForDense, sparseInputTransfer } from '../../core/dense/sparseInput.js'
import {
  computeDepthMaps as workerComputeDepthMaps,
  depthAck as workerDepthAck,
  depthBackend as workerDepthBackend,
  depthGpuAgain as workerDepthGpuAgain,
  depthStop as workerDepthStop,
  measureDepthMaps as workerMeasureDepthMaps,
  planDepthViews,
  POOL_SIZE,
  cancelRun,
  isWorkerCrash,
  releaseIdleWorkers,
  endIdleWorkers,
  filterDepthMaps as workerFilterDepthMaps,
  fillDepthMaps as workerFillDepthMaps,
  throwIfCancelled,
  isAbort,
} from '../../workers/computeClient.js'
import * as opfs from '../../utils/opfs.js'
import { serializeDepthMap } from '../../core/dense/depthMapCodec.js'
import { depthRunOrderFor } from '../../core/dense/depthOrder.js'
import { depthBudgets, depthPreflight, planRunSize, sizeOfMaps } from '../../core/dense/depthPreflight.js'
import { DEFAULT_BUDGET_BYTES, formatBytes } from '../../core/dense/memBudget.js'
import { AUTO_DETAIL, BASE_DETAIL, detailLine, detailNotice, keptDetail } from '../../core/dense/depthDetail.js'
import {
  contiguousChunks,
  depthWorkerCount,
  filterSplit,
  joinDepthParts,
  mergeDepthSummaries,
} from '../../core/dense/depthSplit.js'
import { bigArrayCaps } from '../../core/bigArray.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { pluralize } from '../../core/textFormat.js'
import { createLogPacer } from '../../utils/blockProgress.js'
import { canContinue, journalKey, journalSettings, journalWriter, startJournal } from '../../core/runJournal.js'
import {
  depthMapsKey,
  depthRunShape,
  depthSearchShape,
  reusableDepthMaps,
  depthCameraKey,
} from '../../core/dense/depthReuse.js'
import { sourceReach } from '../../core/dense/depthTiles.js'
import { regionCopy } from '../../core/products/region.js'
import { photosSeeingRegion, mapsToMake, regionKey, photosLeftOut } from '../../core/dense/regionPhotos.js'
import { reserveFor, stepSettings, withMemoryStep, showRefusal } from '../memory.js'
import { createGpuRunLimits } from '../gpuStep.js'
import { planDepthVram } from '../../core/vramPlan.js'
import { depthVramMap } from '../../core/dense/depthVramMap.js'
import {
  createDepthPace,
  depthLongNotice,
  depthNotice,
  depthPassBar,
  plausibleGeomShare,
  depthTimeMoved,
  depthMapWork,
  depthUnitsLeft,
  depthWork,
} from '../../core/dense/depthDecision.js'
import { ownSparsePositions } from '../../core/dense/sparseInput.js'
import { roughDuration, timeFor, timeText } from '../../core/runTimes.js'
import { backendName, madeText } from '../../core/leftGpu.js'
import { createGpuLeave, NOTICE_MS } from '../leftGpu.js'
import { showToast } from '../../composables/useToasts.js'
import { decisionText, keepGeomShare, machineFor } from '../stepDecision.js'
import { DETAIL_SCALE, capacityCheck } from '../../core/dronedb/capacityGate.js'
import { chooseDepthRun, keepDepthPace } from './depthChoice.js'
import { chooseDepthDetail, depthGeomShare } from './depthDetail.js'
import { createFirstPassRelease } from './depthRelease.js'

// The backend lines of a depth run split over the pool (workers/ops/dense.js), the same
// from every worker.
const SAME_ON_EVERY_WORKER = /^Depth maps: (backend = |GPU requested but no adapter)/

// Whether a stopped run in this phase still has maps to match.
const hasMatching = (phase) => phase === 'pass1' || phase === 'pass2'

// A grey image (a film scan) is held as one channel, which the plan charges at half a colour
// photo's raster: its pyramid's channels, else the file's samples per pixel.
const isGrey = (im) => (im.pyramidIndex?.channels ?? im.meta?.channels) === 1

// What a unit of the matching costs, of a run's resolved settings (depthDecision.js depthWork).
const workSettings = (settings) => {
  const { window, iterations } = depthMapSettings(settings)
  return { window, windowStep: settings.windowStep ?? DENSE_TUNING.windowStep, iterations }
}

const methodName = (method) =>
  method === 'full' ? 'Full (ACMH, planar prior, geometric pass)' : 'Fast (best-K, one pass)'

// On the CPU with threads (shared memory: a cross-origin isolated page), one worker runs
// every map on all cores (workers/ops/dense.js cpuThreads): several workers would each
// start a pool that size.
const cpuThreadsHere = () =>
  DENSE_TUNING.cpuDepthThreads && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined'

// The workers a run of `n` maps on the CPU splits over: without threads the maps split
// over the pool (core/dense/depthSplit.js), as many as the memory budget holds. A run with
// wasm planes (planDepthRun) is planned for one worker: it stays on one. →
// { workers, perWorkerBytes, budget }
function cpuDepthWorkers(images, n, settings) {
  const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
  if (n <= 1 || cpuThreadsHere() || settings.wasmPlanes) return { workers: 1, perWorkerBytes: 0, budget }
  // One worker's peak: its raster cache plus the run's shared inputs (counted whole).
  const { need: perWorkerBytes } = depthPreflight({
    images,
    uses: null,
    nMaps: images.length,
    settings: { ...settings, streamMaps: true },
    onGpu: false,
  })
  return { workers: depthWorkerCount({ n, poolSize: POOL_SIZE, budget, perWorkerBytes }), perWorkerBytes, budget }
}

export function createDepthRun({
  activeRegion,
  areaSuggestion,
  beginStreamedDepthMaps,
  cancelled,
  depthMaps,
  depthMapsMeta,
  depthMapsRegion,
  depthSummary,
  images,
  imagesStore,
  isPersisting,
  loadDepthIndexIntoMeta,
  log,
  mainSparseCloud,
  persistDepthMaps,
  projects,
  reconStatus,
  sensors,
  summary,
  withRegion,
}) {
  // Dense Stage A — Build Depth Maps. Runs PatchMatch MVS in the worker over the
  // sparse cloud's registered cameras, stores the raw depth maps for fusion, and
  // pushes a display depth image into each image (viewer overlay). Needs a sparse
  // cloud whose points carry view-tracks; these are now persisted, so a restored
  // project works without rebuilding (legacy models saved before this still need
  // a Reconstruct re-run).
  // `resume`: the journal a dead tab's run left (core/runJournal.js, the Continue prompt
  // on open). Its saved maps are kept and only the rest are computed.
  // The frame lookups a depth run needs: each image's lens and composed self-cal bag
  // (core/sfm/displayFrame.js), and its film transform from the sparse run. Copied out
  // of the raw rows: the summary is reactive state, and its nested A / frame read
  // through it are Proxies the worker cannot receive.
  // The main sparse cloud's own calibration where it has one (displayFrame.js
  // calibrationSnapshot), else the project's run summary (a cloud saved before it).
  function depthFrames() {
    const calibration = mainSparseCloud.value?.calibration ? toRaw(mainSparseCloud.value.calibration) : null
    const frameModel = makeFrameModelResolver({ calibration, summary: toRaw(summary.value), sensors: sensors.value })
    const fidByUuid = new Map(
      ((calibration ?? toRaw(summary.value))?.fiducialTransforms ?? []).map((t) => [
        t.uuid,
        structuredClone({ A: t.A, transform: t.transform ?? null, frame: t.frame }),
      ]),
    )
    // A rolling-shutter photo is resampled onto its principal row's pose as it is read
    // (core/sfm/rollingShutter.js rollingShutterWarps).
    const cloud = mainSparseCloud.value
    const rsWarps = cloud ? rollingShutterWarps(cloud.cameras, cloud.points) : new Map()
    return { frameModel, fidByUuid, rsWarps }
  }
  // One image's camera as the run hands it to the worker (plain arrays and objects).
  function depthCamera(uuid, cam, im, { frameModel, fidByUuid, rsWarps }) {
    const { dist, selfCal, refraction } = frameModel(im)
    return {
      R: cam.R.map((row) => [...row]),
      t: [...cam.t],
      K: { fx: cam.K.fx, fy: cam.K.fy, cx: cam.K.cx, cy: cam.K.cy },
      dist,
      selfCal,
      fid: fidByUuid.get(uuid) ?? null,
      // Only when the photo has one, so a global-shutter camera's key is unchanged.
      ...(rsWarps?.get(uuid) ? { rs: structuredClone(rsWarps.get(uuid)) } : {}),
      // Its atmospheric refraction (refraction.js), likewise only when it has one.
      ...(refraction ? { refraction } : {}),
      // Keep valid depth maps compares the mask too (core/dense/depthReuse.js): its content
      // hash, known from the image record before the mask loads; a mask from before the
      // hash existed keys as present until it is next set.
      maskKey: maskKeyOf(im),
    }
  }
  // The working grid's basis of a photo: the canonical frame of a film scan, else its own
  // pixels (0 where unknown).
  const frameSize = (fid, im) => ({
    width: fid?.frame?.width ?? im.meta?.width ?? 0,
    height: fid?.frame?.height ?? im.meta?.height ?? 0,
  })
  // Every enabled photo of the main model, with its camera as a run hands it to the worker.
  // A film scan without its film frame is left out, as in a run.
  function posedPhotos() {
    const cloud = mainSparseCloud.value
    if (!cloud) return []
    const imgByUuid = new Map(images.value.map((im) => [im.uuid, im]))
    const frames = depthFrames()
    return [...cloud.cameras].flatMap(([uuid, cam]) => {
      const im = imgByUuid.get(uuid)
      if (!im || !isImageEnabled(im) || frames.frameModel(im).filmMissing) return []
      const camera = depthCamera(uuid, cam, im, frames)
      return [{ uuid, ...camera, ...frameSize(camera.fid, im), grey: isGrey(im), mask: im.mask?.blob ?? null }]
    })
  }
  // uuid → depthCameraKey of those photos: what Keep valid depth maps compares with the
  // saved index (the depth dialog's effect line).
  function depthCameraKeys() {
    return Object.fromEntries(posedPhotos().map((photo) => [photo.uuid, depthCameraKey(photo)]))
  }
  // Said where depth maps are read (`product`, `source`: the log's): how many photos that
  // see the present Region (every photo without one) they leave out, as they were made for
  // another one.
  function warnPhotosLeftOut(product, source) {
    const made = depthMapsRegion.value
    const n = made ? photosLeftOut(posedPhotos(), made, activeRegion()) : 0
    if (n)
      log(
        `${product}: ${pluralize(n, 'photo')} of the area to cover ${n === 1 ? 'has' : 'have'} no depth map, as the ` +
          'depth maps were made for another region; build the depth maps again',
        'warn',
        source,
      )
  }
  // How many photos a run gives a map, for the dialog's effect lines: with a Region, those
  // that see it.
  function depthPhotoCount() {
    const photos = posedPhotos()
    const region = activeRegion()
    return region ? photosSeeingRegion(photos, region).length : photos.length
  }

  // The limits of the computer, for a project that has them.
  const computerLimits = () => projects.currentProject?.dataset?.limits ?? null

  // What an automatic detail is kept for: the photos that get a map, and the Region.
  const detailWork = (photos, region) =>
    journalKey({ photos: photos.map((photo) => photo.uuid).sort(), region: regionKey(region) })
  // One past the limits of this computer counts as none, so that it is chosen again within them.
  function keptChoice(work, photos) {
    const detail = keptDetail(projects.currentProject?.depthDetail, work)
    const over =
      detail && capacityCheck({ step: 'depth', limits: computerLimits(), photos, scale: DETAIL_SCALE[detail] })
    return over ? null : detail
  }
  // The photos of a run now: every one of them, the indices of those that get a map, and `work`.
  function photosNow() {
    const photos = posedPhotos()
    const active = activeRegion()
    const region = active ? regionCopy(active) : null
    const mapped = region ? photosSeeingRegion(photos, region) : photos.map((_, i) => i)
    const work = detailWork(
      mapped.map((i) => photos[i]),
      region,
    )
    return { photos, region, mapped, work }
  }
  // The detail that an automatic run would take again, or null where one is still to be chosen.
  function keptDepthDetail() {
    if (!projects.currentProject?.depthDetail) return null
    const { photos, work } = photosNow()
    return keptChoice(work, photos)
  }

  // What the automatic detail would be now, for the dialog before Run: chooseDepthDetail on
  // the facts of a run, with nothing measured. `asked`: what Run would hand over. `memo`: an
  // object of the caller's, for as long as the model, its photos and the Region are the same:
  // what follows from them alone is kept in it, as each change of a setting asks again.
  // → null without a model to make maps of.
  async function previewDepthDetail(asked, memo = {}) {
    const cloud = mainSparseCloud.value
    const { photos, region, mapped, work: of } = (memo.now ??= photosNow())
    if (!cloud || !photos.length) return null
    const kept = keptChoice(of, photos)
    if (kept) return chooseDepthDetail({ kept })
    const settings = { ...stepSettings(asked, { gpu: !!asked.useGpu }), quality: BASE_DETAIL }
    const { maxSources, minAngleDeg, window } = depthMapSettings(settings)
    const sceneType = projects.currentSceneType ?? null
    const input = { maxSources: Math.min(16, maxSources), minAngleDeg, window, region, sceneType }
    const key = JSON.stringify([input.maxSources, minAngleDeg, window])
    if (memo.key !== key) {
      memo.key = key
      memo.plan = planDepthViews({ images: photos, sparse: packSparseForDense(cloud.points), ...input })
    }
    const { views, uses, reach } = await memo.plan.catch((err) => {
      memo.key = null // asked again the next time
      throw err
    })
    const info = await workerDepthBackend(0, { gpu: !!settings.useGpu })
    const useGpu = !!(settings.useGpu && info.gpu)
    const gpu = await createGpuRunLimits({ useGpu, log: () => {}, source: 'Dense', probe: false })
    const maxDim = qualityToMaxDim(BASE_DETAIL, nativeLongSide(images.value))
    const work = (method) => ({
      ...depthWork(method, {
        maps: depthMapWork(photos, views, mapped, maxDim),
        settings: workSettings(settings),
        processors: [],
        workers: cpuDepthWorkers(photos, mapped.length, { ...settings, maxDim, useGpu: false }).workers,
      }),
      maps: mapped.length,
    })
    return chooseDepthDetail({
      images: photos,
      views,
      uses,
      reach: () => reach,
      mapped,
      settings,
      info,
      useGpu,
      // What the GPU shares of the computer's memory is the run's to plan.
      gpuLimits: () => gpu.limits,
      persisting: isPersisting(),
      limits: computerLimits(),
      speed: (forTime) =>
        chooseDepthRun({ selected: settings.method ?? 'auto', useGpu, info, work, forTime, log: () => {} }),
    })
  }

  // A stopped run's journal, held against the files it continues from (they can be deleted
  // meanwhile): in the first pass a map that is gone is computed again; in a later one the
  // whole set is needed, and without it the run starts again (→ null).
  async function journalWithFiles(journal) {
    const present = await opfs.depthFilesPresent(projects.currentProjectId)
    if (journal.phase === 'pass1') {
      const n = journal.done.length
      journal.done = journal.done.filter((m) => present(m.uuid))
      if (journal.kept) journal.kept = journal.kept.filter((uuid) => present(uuid))
      if (journal.done.length < n)
        log(`${pluralize(n - journal.done.length, 'saved depth map')} gone: computed again`, 'warn', 'Dense')
      return journal
    }
    // Staged planes count: they take their places while the geometric pass still runs.
    const promoting = { pass2: 'g', promote: 'g', promoteFilter: 'f' }[journal.phase]
    if (journal.metas?.every((m) => present(m.uuid, promoting))) return journal
    log('The stopped depth-map run cannot continue (saved depth maps are gone); starting again', 'warn', 'Dense')
    return null
  }

  // `continued`: this call is the one continue after a worker crash (below), so a second
  // crash ends the run; `region` is then the Region of the run it continues.
  // → { unchanged: true } when every saved map is still valid and kept.
  // `confirmStart(notice)` → false to not start: asked where a person started the run and
  // there is something to tell before it (core/dense/depthDecision.js depthNotice). Without
  // it the notice is shown and the run goes on. → { declined: true } when not started.
  // `shownDetail`: the automatic detail that the user saw before the run, or null. `chosen`: the
  // detail asked for was taken in the question of an automatic run.
  const computeDepthMaps = (settings = {}, onProgress, options = {}) =>
    withMemoryStep('depth', settings, { gpu: !!settings.useGpu, source: 'Dense' }, (step) =>
      runDepthStage(step, onProgress, options),
    )

  async function runDepthStage(
    step,
    onProgress,
    {
      resume = null,
      continued = false,
      region: ofRun = null,
      confirmStart = null,
      shownDetail = null,
      chosen = false,
      onDetail = null,
      toldLong: toldBefore = false,
    },
  ) {
    let settings = step.settings
    const tRun = performance.now()
    // Debug ▸ Flags / `set depth.…` (consoleSettings.js): merged into the settings, so they
    // reach the workers and the keys of the journal and of the kept maps. A continued run
    // carries them already.
    if (!continued) settings = applyTuningOverrides('depth', { ...settings }, (m) => log(m, 'warn', 'Dense'))
    // The settings as asked, before anything is resolved into them: what a continue after a
    // worker crash starts from.
    let asked = settings
    const cloud = mainSparseCloud.value
    if (!cloud || cloud.cameras.size < 2) {
      log('Build a sparse model with 2 or more cameras first', 'warn', 'Dense')
      return
    }
    const hasTracks = cloud.points.viewTotal > 0
    if (!hasTracks) {
      log('The sparse model has no tracks — build it again first', 'warn', 'Dense')
      return
    }
    reconStatus.value = 'running'
    let writeFailure = null // the first depth map that could not be saved (see beginStreamedDepthMaps)
    // The streamed run and its journal once they exist: what a continue after a worker
    // crash starts from.
    let live = null
    try {
      // Rebuild every value as plain arrays/objects: cloud cameras + points are
      // reactive Pinia state, and Vue's Proxy wrappers can't be structured-cloned
      // to the worker ("object can not be cloned").
      const imgByUuid = new Map(images.value.map((im) => [im.uuid, im]))
      const sensorById = new Map(sensors.value.map((s) => [s.id, s]))
      // WS2: composed radial distortion {k1,k2,k3} the sparse run self-calibrated per
      // sensor — or per image, for one with no sensor (folded into the keypoints
      // there). Passed to dense as a SECOND bag (`selfCal`) applied after the
      // calibrated `dist` — dense's camera K is the BA-refined K the fold used, so it
      // reproduces the same pinhole frame as the sparse cloud. The one lookup that
      // knows both row kinds is the frame-model resolver (core/sfm/displayFrame.js).
      const ownLens = (mainSparseCloud.value?.calibration?.groups ?? []).filter((g) => g.dist || g.selfCal)
      const selfCalRows = mainSparseCloud.value?.calibration ? [] : (summary.value?.selfCalDistortion ?? [])
      // F4: per-image scan→canonical transform from the sparse run. The dense
      // stage reproduces that exact frame (it must NOT re-fit) — the sparse run
      // defines it. Fail loudly if a film image is in the cloud but its transform
      // is missing (a stale/partial summary would silently mis-warp its raster).
      const frames = depthFrames()
      const { fidByUuid } = frames
      const inputImages = []
      let disabled = 0
      for (const [uuid, cam] of cloud.cameras) {
        const im = imgByUuid.get(uuid)
        if (!im) continue
        // Disabled (core/imageEnabled.js): no map, and no source for the others' maps.
        if (!isImageEnabled(im)) {
          disabled++
          continue
        }
        // Lens distortion for this image's sensor — the worker undistorts the raster
        // so depth maps / fusion / DEM / ortho all stay pinhole (matches sparse).
        const s = im.sensorId ? sensorById.get(im.sensorId) : null
        const fid = fidByUuid.get(uuid) ?? null
        if (expectsFilmFrame(s) && !fid) {
          // Three distinct causes — point the user at the actual fix, not always "re-run".
          const cal = s.fiducialCalibration
          const nMarks = isFiducialCalibrated(cal) ? cal.marks.length : 0
          const nObs = im.fiducialDetections?.length || 0
          let why
          if (nMarks < 3) {
            why =
              `its detected fiducials are not calibrated (${nMarks} metric marks, need ≥3) — ` +
              `run Calibrate Fiducials, then re-run the sparse reconstruction`
          } else if (nObs < 3) {
            why =
              `this image has ${pluralize(nObs, 'accepted fiducial detection')} (need ≥3) — ` +
              `run Detect Fiducials or review its spots, then re-run the sparse reconstruction`
          } else {
            why =
              `the last sparse run produced no interior-orientation transform for it — ` +
              `re-run the sparse reconstruction before building the dense cloud`
          }
          log(`${im.name} skipped — ${why}.`, 'error', 'Dense')
          continue
        }
        // A TIFF's lossless compute PNG may still be encoding right after ingest;
        // wait for it (rejects if its transcode failed) so dense reads the PNG,
        // never the lossy display JPEG — see the computeUrl invariant. A Cancel while it
        // waits stops the run here.
        throwIfCancelled()
        await imagesStore.whenComputeReady(im)
        inputImages.push({
          uuid,
          name: im.name,
          url: photoSourceOf(im),
          // Per-image mask (if any) so masked regions are excluded from the dense cloud.
          mask: im.mask?.blob ?? null,
          // Pose, K, the lens (the sensor's, or the run's self-calibrated fisheye), the
          // composed self-cal bag applied after it (null when self-cal was off for it) and
          // the film scan→canonical warp.
          ...depthCamera(uuid, cam, im, frames),
          // The working grid's basis, so the worker's memory pre-flight counts real
          // pixels, not maxDim².
          ...frameSize(fid, im),
          grey: isGrey(im),
        })
      }
      if (disabled) log(`${pluralize(disabled, 'disabled image')} left out of the depth maps`, 'info', 'Dense')
      // Nothing possible, which is not the same as nothing to do: the maps there are belong to
      // photos that the model no longer uses.
      if (!inputImages.length) {
        log('Depth maps: none of the photos of the sparse model can be used', 'error', 'Dense')
        reconStatus.value = 'error'
        return
      }
      if (ownLens.length) {
        const terms = (d) =>
          ['k1', 'k2', 'k3', 'k4', 'p1', 'p2', 'b1', 'b2']
            .filter((k) => d?.[k])
            .map((k) => `${k} ${d[k].toFixed(5)}`)
            .join(', ')
        const parts = ownLens.map(
          (g) =>
            `${
              g.sensorId != null
                ? (sensorById.get(g.sensorId)?.label ?? String(g.sensorId).slice(0, 6))
                : (imgByUuid.get(g.imageUuid)?.name ?? 'image')
            }${g.dist?.fisheye ? ' fisheye' : ''} ${terms(g.dist) || 'pinhole'}` +
            (g.selfCal ? ` (+ correction ${terms(g.selfCal)})` : ''),
        )
        log(`Undistorting with the sparse model's own lens — ${parts.join('; ')}`, 'info', 'Dense')
      }
      if (selfCalRows.length) {
        const parts = selfCalRows.map(
          (d) =>
            `${
              d.sensorId != null
                ? (sensorById.get(d.sensorId)?.label ?? d.sensorId.slice(0, 6))
                : (imgByUuid.get(d.imageUuid)?.name ?? 'image')
            }${d.fisheye ? ' fisheye' : ''} k1 ${(d.k1 || 0).toFixed(5)}` +
            `${d.k2 ? `, k2 ${d.k2.toFixed(5)}` : ''}${d.k3 ? `, k3 ${d.k3.toFixed(5)}` : ''}` +
            `${d.k4 ? `, k4 ${d.k4.toFixed(5)}` : ''}`,
        )
        log(`Applying self-calibrated distortion from the sparse run — ${parts.join('; ')}`, 'info', 'Dense')
      }
      // The Region, read once: the photos, the keys and both passes of this run go by it,
      // also where it is changed while the run is under way, before a worker crash too.
      const region = continued ? ofRun : withRegion({}).region
      // The photos that get a map. With a Region, those that cannot see it get none; every
      // photo stays a source view (core/dense/regionPhotos.js).
      const inView = region ? photosSeeingRegion(inputImages, region) : null
      const seeing = inView && inView.length < inputImages.length ? inView : null
      // Their indices into `inputImages`: what the estimates, the passes and the counts are of.
      const mapped = seeing ?? inputImages.map((_, i) => i)
      const nMaps = mapped.length
      const notSeeing = inputImages.length - nMaps
      if (!nMaps) {
        log('Depth maps: no photo of the sparse model sees the region; move or clear it', 'error', 'Dense')
        reconStatus.value = 'error'
        return
      }
      // Said before the maps start, and the run goes on: a workflow is never held.
      const moreGround = areaSuggestion?.()
      if (moreGround)
        log(
          `The photos see ${moreGround.toFixed(1)} times the ground inside the flight outline. An area of interest ` +
            'leaves out the rest: Tools ▸ Model ▸ Region ▸ From the flight, or type "region outline"',
          'info',
          'Dense',
        )
      if (notSeeing)
        log(
          `Depth maps: ${nMaps} of ${pluralize(inputImages.length, 'photo')} see the region; the other ` +
            `${notSeeing} get no depth map and stay source views of their neighbours`,
          'info',
          'Dense',
        )
      // Packed typed arrays, transferred (core/dense/sparseInput.js) — not an object
      // plus a views array per point, structured-cloned.
      let sparse = packSparseForDense(cloud.points)

      // The image's depth preview (display PNG), then drop it from the map.
      let previews = 0
      const takePreview = (m) => {
        const im = imgByUuid.get(m.uuid)
        if (im && m.displayBlob) {
          imagesStore.updateDepth(im.id, m.displayBlob, { quiet: true, persistSync: false })
          previews++
        }
        delete m.displayBlob
      }
      // Streamed whenever the maps can be saved: each finished map is
      // written and released at once, and the cross-view filter runs as its own pass
      // over the saved files. Holding every map to the end (the in-memory path, kept
      // for a project that cannot save) made the preflight refuse ~100+ images.
      // A map that cannot be saved (storage full) stops the run: the rest could not
      // be kept either, and the worker would spend minutes computing them.
      // The run journal's key: the model, the images, the settings the dialog asked for and
      // the depth search that follows the project's type. A stopped run continues only on the
      // same four (core/runJournal.js), so its maps are all of one search.
      const requested = journalSettings(structuredClone(toRaw(settings)))
      const sceneType = projects.currentSceneType ?? null
      // With a Region, its shape too: a run does not continue once it changed.
      const runKey = () =>
        journalKey({
          sparse: [cloud.id, cloud.createdAt ?? null],
          images: inputImages.map((im) => im.uuid),
          settings: requested,
          search: depthSearchShape(sceneType),
          ...(region ? { region: regionKey(region) } : {}),
        })
      let journal = null
      if (resume && isPersisting()) {
        const verdict = canContinue(resume, runKey())
        if (verdict.ok) journal = await journalWithFiles(structuredClone(resume))
        else log(`The stopped depth-map run cannot continue (${verdict.why}); starting again`, 'warn', 'Dense')
        // It starts again: a detail that was left to WebSfM still is.
        if (!journal && resume.auto) settings = { ...settings, quality: AUTO_DETAIL }
      }
      // Resolve a quality preset → working maxDim from the largest native image
      // dimension (Step 3), unless the user set an explicit maxDim in Advanced. A
      // quality whose projected peak exceeds the memory budget steps down (High →
      // Medium → Low) with a warning, rather than the worker refusing to start.
      // A blank "Consistent views" follows the project's scene type (geomFilter.js
      // autoMinConsistent), resolved where the filter reads it.
      if (settings.geomConsistency !== false && (settings.minConsistent == null || settings.minConsistent === '')) {
        log(
          `Consistent views auto → ${autoMinConsistent(sceneType)} ` +
            `(${sceneType === 'object' ? 'object capture' : 'aerial / mapping'} project)`,
          'info',
          'Dense',
        )
      }
      const nativeLong = nativeLongSide(images.value)
      // The maps start on fresh workers: one that stayed idle since an earlier stage still
      // holds that stage's memory. Before the backend below, never after it: the GPU device
      // it prepares lives in its worker.
      endIdleWorkers()
      // A continued run that waited for its GPU asks a new worker as one that lost a device.
      let info = await workerDepthBackend(0, { gpu: !!settings.useGpu, again: !!journal?.gpuAway })
      const useGpu = !!(settings.useGpu && info.gpu)
      // What the maps plan with on the GPU: its limits, and its memory, measured once for a
      // computer. A limit that a lost device lowered holds for a continued run too.
      let depthGpu = await createGpuRunLimits({ useGpu, log, source: 'Dense' })
      depthGpu.keep(journal?.vramLimit)
      // Smaller tiles than the run's own, for want of GPU memory: they can change the maps.
      const saySmallerTiles = ({ tilePx, over, needBytes, limitBytes }, limits) => {
        const limit = over === 'vram' && limits?.inRam ? 'memory' : over
        step.reduced(msg('memory.change.depthTiles'), needBytes, limitBytes, limit)
        log(
          `Depth maps: tiles of ${tilePx.toLocaleString('en')} px, so that each kernel call fits the GPU`,
          'info',
          'Dense',
        )
      }
      // The views the worker will choose (the same rule, inputs and settings): the plan
      // charges the rasters held at once as the run goes, not every photo's.
      const { maxSources: viewsMax, minAngleDeg, window } = depthMapSettings(settings)
      const {
        views,
        uses: usesInOrder,
        index: sparseIndex,
      } = depthRunViews({ images: inputImages, sparse, maxSources: Math.min(16, viewsMax), minAngleDeg })
      // In the order the worker runs them (core/dense/depthOrder.js).
      const { uses } = depthRunOrderFor(inputImages, usesInOrder)
      const depths = searchedDepths({
        images: inputImages,
        sparse,
        index: sparseIndex,
        settings: { region, sceneType },
      })
      // How large a tile's crops of the sources are, once for all the plans of the run.
      let measured = null
      const reach = () => (measured ??= sourceReach(inputImages, uses, depths, window))
      // What a run of `method` on the GPU (`onGpu`) or the CPU resolves: `resolved`, the
      // settings it hands the worker, `vramTilePx` the tile that the GPU's memory left it (null:
      // its own), `gpu` its plan there, and `report()`, which says what was changed to fit. It
      // is asked several times before the run is decided, so it changes and says nothing.
      // The method: Full is ACMH + planar prior + geometric pass, Fast best-K in one pass.
      // An explicit low-level choice (bench, console) still wins. The maps of one run have one
      // size: a continued run works at the one it began with, wherever it runs now.
      const planFor = (method, onGpu) => {
        const notes = []
        const resolved = {
          ...settings,
          ...(journal?.maxDim > 0 && { maxDim: journal.maxDim }),
          sceneType,
          useGpu: onGpu,
          viewSelection: settings.viewSelection ?? (method === 'full' ? 'acmh' : 'bestk'),
          planarPrior: settings.planarPrior ?? method === 'full',
          geomPass: settings.geomPass ?? method === 'full',
        }
        // The working size and whether the maps run in tiles (core/dense/depthMap.js
        // planDepthRun): the quality's size when it fits whole; past the GPU's texture side
        // or the budget, tiles when they keep more of it, else the largest size that fits.
        const { budget, ramBudget } = depthBudgets(settings)
        const explicit = resolved.maxDim > 0 ? resolved.maxDim : null
        const plan = (quality, cap, ram = ramBudget) =>
          planRunSize({
            quality,
            maxDim: explicit,
            budget: cap,
            ramBudget: ram,
            images: inputImages,
            uses,
            reach,
            settings,
            onGpu,
            texLimit: info.maxTextureDim,
            streamMaps: isPersisting(),
            full: resolved.planarPrior || resolved.geomPass,
          })
        const fit = resolved.quality || explicit ? plan(resolved.quality, budget) : null
        // Not even Low's size fits: the quality's own size, which the worker's pre-flight refuses.
        if (!fit && resolved.quality && !explicit) resolved.maxDim = qualityToMaxDim(resolved.quality, nativeLong)
        if (fit && !explicit) {
          const asked = qualityToMaxDim(resolved.quality, nativeLong)
          resolved.maxDim = fit.maxDim
          notes.push(() => {
            // The fit lowered the size: by the budget, or by a plane past one browser buffer.
            if (fit.reduced) {
              log(
                depthStepDownText({
                  quality: resolved.quality,
                  asked,
                  need: plan(resolved.quality, Infinity, 0).proj.total,
                  budget: fit.wasmPlanes ? ramBudget : budget,
                  maxDim: fit.maxDim,
                  fitBytes: fit.proj.total,
                  inBuffers: !fit.wasmPlanes,
                  canRaise: fit.wasmPlanes ? true : undefined,
                }),
                'warn',
                'Dense',
              )
              const change = msg('memory.change.depthSize', { px: fit.maxDim, asked })
              step.reduced(change, plan(resolved.quality, Infinity, 0).proj.total)
            }
            log(
              `Quality '${resolved.quality}' → working ≤${fit.maxDim}px ` +
                `(¼-scale presets of ${nativeLong}px native)`,
              'info',
              'Dense',
            )
          })
        }
        resolved.wasmPlanes = !!fit?.wasmPlanes
        if (resolved.wasmPlanes)
          notes.push(() =>
            log(
              `Depth maps: each map's planes are kept in WebAssembly memory, outside the ` +
                `${formatBytes(budget)} of buffers the run may hold — ≈ ${formatBytes(fit.proj.total)} in all against ` +
                `the ${formatBytes(ramBudget)} memory limit, ${formatBytes(fit.proj.pool)} of it in buffers`,
              'info',
              'Dense',
            ),
          )
        // An explicit tile size (bench, console) wins, as the other low-level choices do.
        resolved.tilePx = settings.tilePx > 0 ? settings.tilePx : fit?.tilePx || 0
        if (resolved.tilePx > 0) {
          const why = !(fit?.tilePx > 0)
            ? 'set to'
            : onGpu && info.maxTextureDim > 0 && Math.min(resolved.maxDim, nativeLong) > info.maxTextureDim
              ? `past the GPU's texture limit of ${info.maxTextureDim.toLocaleString('en')} px`
              : `too large for one pass within the ${formatBytes(budget)} budget`
          // Each tile starts from its own random planes, so a map in tiles is not the map in one
          // piece. Nothing is said where every map is within one tile, or where a set size
          // does not fit in tiles either, which the worker's pre-flight refuses.
          const fits = fit?.proj.total <= (fit?.wasmPlanes ? ramBudget : budget)
          const { maxDim, tilePx } = resolved
          notes.push(() => {
            if (why.startsWith('too large') && fits && fit.proj.tiles > 0)
              step.reduced(msg('memory.change.depthTiles'), plan(resolved.quality, Infinity, 0).proj.total)
            log(
              why === 'set to'
                ? `Depth maps: tiles of ${tilePx.toLocaleString('en')} px, as set`
                : `Depth maps: ${maxDim.toLocaleString('en')} px is ${why}, so each map runs in tiles of ` +
                    `${tilePx.toLocaleString('en')} px (≈ ${formatBytes(fit.proj.total)})`,
              'info',
              'Dense',
            )
          })
        } else if (onGpu && resolved.maxDim > 0) {
          // A whole map past the texture side cannot upload (and its CPU fallback runs out
          // of WebAssembly memory): hold it at the limit and say so.
          const tex = holdToTextureLimit(resolved.maxDim, nativeLong, info.maxTextureDim)
          if (tex.held) {
            const asked = resolved.maxDim
            notes.push(() =>
              log(
                `Depth maps: working size held at ${tex.maxDim.toLocaleString('en')} px, the GPU's texture limit ` +
                  `(${asked.toLocaleString('en')} px asked of ${nativeLong.toLocaleString('en')} px photos)`,
                'warn',
                'Dense',
              ),
            )
            resolved.maxDim = tex.maxDim
          }
        }
        // A tile that the GPU's memory left the run holds for all its maps, as they are one set,
        // on either processor and whatever this plan would take.
        let vramTilePx = journal?.vramTilePx ?? null
        if (vramTilePx) resolved.tilePx = Math.min(resolved.tilePx || Infinity, vramTilePx)
        // What a kernel call holds must also fit the GPU, and the memory it shares with the rest
        // of the run (core/vramPlan.js): in smaller tiles, or not at all (`tooSmall`).
        let gpu = null
        if (onGpu) {
          const passIn = (tilePx) =>
            depthPreflight({
              images: inputImages,
              uses,
              depths,
              nMaps: inputImages.length,
              settings: { ...resolved, tilePx, streamMaps: isPersisting() },
              onGpu,
            })
          const { tilePx } = resolved
          const room = step.gpuRoom(passIn(tilePx).bytes)
          const map = { ...depthVramMap(inputImages, resolved), tilePx, holds: (tile) => !passIn(tile).over }
          const planWithin = (limits) => planDepthVram({ ...map, limits })
          const limits = depthGpu.within(room)
          const vram = limits && planWithin(limits)
          gpu = { room, planWithin, tooSmall: !!vram && !vram.gpu }
          if (vram?.gpu && vram.short) {
            resolved.tilePx = vramTilePx = vram.tile
            notes.push(() => saySmallerTiles({ tilePx: vram.tile, ...vram.short }, limits))
          }
        }
        return { resolved, vramTilePx, gpu, report: () => notes.forEach((note) => note()) }
      }
      // Each map's size of work: its working pixels and sources (core/dense/depthDecision.js).
      const mapWork = (maxDim) => depthMapWork(inputImages, views, mapped, maxDim)
      const lanesOf = (resolved) => (resolved.useGpu ? 1 : cpuDepthWorkers(inputImages, nMaps, resolved).workers)
      const workOf = (method, onGpu) => {
        const { resolved, gpu } = planFor(method, onGpu)
        const maps = mapWork(resolved.maxDim)
        const cpuLanes = lanesOf({ ...resolved, useGpu: false })
        return {
          ...depthWork(method, {
            maps,
            settings: workSettings(settings),
            processors: [],
            workers: cpuLanes,
            gpuTooSmall: !!gpu?.tooSmall,
          }),
          maps: maps.length,
        }
      }
      // The speed of one crop of a photo of the usual number of sources, with all of them.
      const measureMethod = (method, processor, limitMs, firstLimitMs, wholeMs) => {
        const byUuid = new Map(inputImages.map((im) => [im.uuid, im]))
        const bySources = mapped
          .filter((i) => views.get(i).length)
          .sort((a, b) => views.get(a).length - views.get(b).length)
        const i = bySources[bySources.length >> 1]
        const ref = inputImages[i]
        return workerMeasureDepthMaps(
          {
            ref,
            sources: views.get(i).map((uuid) => byUuid.get(uuid)),
            pos: ownSparsePositions(sparse.pos, sparseIndex.get(ref.uuid)),
            settings: planFor(method, processor === 'webgpu').resolved,
            processor,
            limitMs,
            firstLimitMs,
            wholeMs,
          },
          0,
        )
      }
      // The method is fixed at the start: a continued run keeps the one it began with. The
      // processor is asked again, so a run that left the GPU can go back to it.
      // One whose journal does not name it, in a pass that only Full has, is Full.
      const full = journal?.phase === 'pass2' || journal?.phase === 'promote' ? 'full' : null
      const selected = journal?.method ?? full ?? requested.method ?? 'auto'
      const choose = (measure, canGpu = useGpu, forTime = 0) =>
        chooseDepthRun({
          selected,
          useGpu: canGpu,
          info,
          work: (method) => workOf(method, canGpu),
          measure,
          forTime,
          onMeasure: () => onProgress?.(0, nMaps, msg('progress.label.timingMaps'), 0),
          slowGpuMs: settings.gpuProbeMs,
          log,
        })
      // A GPU call of a measurement that did not end holds the worker's turn at the GPU, and
      // the run's first map would wait behind it: the run gets a fresh worker in its place.
      const freeAbandoned = ({ abandoned }) => {
        if (abandoned) endIdleWorkers({ busyToo: true, keep: Array.from({ length: POOL_SIZE - 1 }, (_, i) => i + 1) })
      }
      // A detail left to WebSfM is chosen here, once, before anything is keyed on it. The
      // speed is measured at the base detail, so that a run which stays there has measured
      // nothing in vain.
      let auto = null // the choice, where one was made now
      const workNow = detailWork(
        mapped.map((i) => inputImages[i]),
        region,
      )
      if (settings.quality === AUTO_DETAIL) {
        settings = { ...settings, quality: BASE_DETAIL }
        // A size set by hand takes the place of the detail: nothing is chosen.
        if (!(settings.maxDim > 0)) {
          auto = await chooseDepthDetail({
            kept: keptChoice(workNow, inputImages),
            images: inputImages,
            views,
            uses,
            reach,
            mapped,
            settings,
            info,
            useGpu,
            gpuLimits: (ramBytes) => depthGpu.within(step.gpuRoom(ramBytes)),
            persisting: isPersisting(),
            limits: computerLimits(),
            speed: async (size) => {
              const choice = await choose(mapped.some((i) => views.get(i).length) ? measureMethod : null, useGpu, size)
              freeAbandoned(choice)
              return choice
            },
          })
          throwIfCancelled()
          onDetail?.(auto.detail)
        }
        const detail = auto?.detail ?? BASE_DETAIL
        settings = { ...settings, quality: detail }
        asked = { ...asked, quality: detail }
        requested.quality = detail
        if (auto) log(`Depth maps: ${render(detailLine(auto))}`, 'info', 'Dense')
      }
      // The project keeps an automatic choice, for these photos: a detail or a size set by hand
      // counts for this run alone.
      const keepChoice = async () => {
        if (!auto && !chosen) return
        await projects.setDepthDetail(projects.currentProjectId, { detail: requested.quality, work: workNow })
      }
      // Keep valid depth maps (core/dense/depthReuse.js): the saved maps whose camera and
      // settings are unchanged are kept, and only the others are computed. A continued
      // run has its own list (the journal) and needs no second one.
      const cameraKeys = Object.fromEntries(inputImages.map((im) => [im.uuid, depthCameraKey(im)]))
      let savedIndex = null
      let present = () => false
      if (!journal && settings.keepMaps !== false && isPersisting()) {
        savedIndex = await opfs.loadDepthIndex(projects.currentProjectId).catch(() => null)
        // Only maps whose files are there: an index can outlive them.
        present = await opfs.depthFilesPresent(projects.currentProjectId)
      }
      // With a Region, only the maps of photos that see it are kept.
      const inRun = new Set(mapped.map((i) => inputImages[i].uuid))
      // Of the maps as they are made: a lost device can change the tile on the way.
      const mapsKeyOf = (method, resolved, vramTilePx) =>
        depthMapsKey(
          depthRunShape(requested, {
            method,
            nativeLong,
            sceneType,
            region,
            maxDim: resolved.maxDim ?? null,
            vramTilePx,
          }),
        )
      const keptFor = (method, { resolved, vramTilePx }) => {
        if (!savedIndex) return []
        const key = mapsKeyOf(method, resolved, vramTilePx)
        return reusableDepthMaps({ index: savedIndex, cloud, key, cameraKeys }).filter(
          (m) => inRun.has(m.uuid) && present(m.uuid),
        )
      }
      const allKept = (kept) => {
        if (kept.length !== nMaps) return false
        log(
          `All ${pluralize(kept.length, 'depth map')} kept — their cameras and settings are unchanged, so there is nothing to compute`,
          'success',
          'Dense',
        )
        reconStatus.value = 'done'
        return true
      }
      // A run that stopped before its journal kept the size of its maps: theirs.
      const listed = journal && [...journal.done, ...(journal.metas ?? [])]
      if (listed?.length && !(journal.maxDim > 0)) {
        journal.maxDim = sizeOfMaps(inputImages, listed)
        if (!journal.maxDim) {
          const message = msg('depthMaps.cannotContinue.sizes')
          showToast(msg('depthMaps.cannotContinue.title'), { detail: message, kind: 'error', ms: 15_000 })
          throw userError(message)
        }
      }
      // The pre-flight of the pass, of `passes` (each the indices of its maps), that comes
      // nearest to its limit or passes it: what the worker refuses it by.
      const tightestPass = (passes, settings, onGpu) =>
        passes
          .filter((maps) => maps.length)
          .map((maps) => {
            const { uses } = depthRunOrderFor(
              inputImages,
              maps.map((i) => usesInOrder[i]),
            )
            return depthPreflight({ images: inputImages, uses, depths, nMaps: maps.length, settings, onGpu })
          })
          .reduce((a, b) => (a.need / a.available >= b.need / b.available ? a : b), {
            over: false,
            need: 0,
            available: 1,
          })
      const mapsWithout = (...sets) => mapped.filter((i) => !sets.some((s) => s.has(inputImages[i].uuid)))
      // Where the maps that a stopped run still has to compute fit at its size, by what the
      // worker refuses a pass by: { gpu, cpu, refusal }. A continued run never changes the size
      // and drops no map: where it fits nowhere it is refused, before anything is changed.
      // The tightest of the passes that are left, on the GPU or the CPU.
      const restOn = (method, onGpu) => {
        const saved = new Set(journal.done.map((m) => m.uuid)),
          final = new Set(journal.kept)
        const passes = [
          mapsWithout(saved, final),
          ...(journal.phase === 'pass1' && method === 'full' ? [mapsWithout(final)] : []),
        ]
        const { resolved, gpu } = planFor(method, onGpu)
        // The GPU's texture side can lower the size, and its memory hold no tile of it: then the
        // run does not fit there. A smaller tile is no reason to leave it, as in one run.
        if (gpu?.tooSmall || (journal.maxDim > 0 && resolved.maxDim !== journal.maxDim))
          return { over: true, need: Infinity }
        return tightestPass(passes, { ...resolved, streamMaps: true }, onGpu)
      }
      const roomForRest = (method) => {
        const gpu = useGpu ? restOn(method, true) : null,
          cpu = restOn(method, false)
        const least = gpu?.over && gpu.need < cpu.need ? gpu : cpu
        const refusal = () => step.refusal(least.need, 'depthContinue', least.available)
        if ((!gpu || gpu.over) && cpu.over) throw refusal()
        return { gpu: !!gpu && !gpu.over, cpu: !cpu.over, refusal }
      }
      // Nothing is measured for a run that has nothing to compute, or only maps to filter.
      const matches = !journal || hasMatching(journal.phase)
      if (matches && depthGpu.limits) {
        // A measured size of the GPU is measured again before it changes the maps or sends them
        // to the CPU (gpuStep.js plan): here, so that all that follows plans with the same one.
        const { gpu } = planFor(selected === 'auto' ? 'full' : selected, true)
        depthGpu.leave(gpu.room)
        await depthGpu.plan(gpu.planWithin)
      }
      const expected = await choose(null)
      const planned = planFor(expected.method, expected.backend === GPU)
      const whole = keptFor(expected.method, planned)
      // Every map is kept, but what they hold of the fill is not what is asked for (Fill
      // clipped surfaces switched, maps saved without it, a fill that stopped or was left
      // out): only the fill runs.
      const wantsFill = fillApplies(planned.resolved)
      if (whole.length === nMaps && savedIndex.fill !== wantsFill) {
        // The whole bar is the fill's, and no time of a map is told or taken from it.
        const report = progressShare(onProgress, 0, 1, 'fill')
        const changed = await fillKeptMaps(whole, planned.resolved, report, {
          saved: savedIndex,
          masked: inputImages.filter((im) => im.mask),
          index: {
            mapsKey: mapsKeyOf(expected.method, planned.resolved, planned.vramTilePx),
            cameraKeys,
            region,
          },
        })
        await keepChoice()
        reconStatus.value = 'done'
        return changed ? {} : { unchanged: true }
      }
      if (allKept(whole)) {
        await keepChoice()
        return { unchanged: true }
      }
      const canMeasure = matches && mapped.some((i) => views.get(i).length)
      const room = journal && matches ? roomForRest(expected.method) : null
      let choice = await choose(canMeasure ? measureMethod : null, useGpu && (!room || room.gpu))
      freeAbandoned(choice)
      if (room && useGpu && !room.gpu) choice = { ...choice, reason: REASONS.ramLimit }
      else if (room && choice.backend === CPU && !room.cpu) {
        // Not on a GPU that cannot compute the maps either.
        if (!useGpu || [REASONS.gpuFailed, REASONS.gpuTooSmall].includes(choice.reason)) throw room.refusal()
        choice = { ...choice, backend: GPU, reason: REASONS.ramLimit }
      }
      throwIfCancelled()
      const { method } = choice
      const onGpu = choice.backend === 'webgpu'
      log(
        `Method ${methodName(method)}` +
          `${selected === 'auto' ? ' — auto' : ''}, on the ${onGpu ? 'GPU' : 'CPU'} (reason ${choice.reason})`,
        'info',
        'Dense',
      )
      const plan = planFor(method, onGpu)
      const { resolved } = plan
      if (plan.gpu) depthGpu.leave(plan.gpu.room)
      // What a plan on the GPU starts from, also one made later, when the run goes back there.
      const unresolved = settings
      settings = resolved
      let { vramTilePx } = plan
      const kept = keptFor(method, plan)
      if (allKept(kept)) {
        await keepChoice()
        return { unchanged: true }
      }
      plan.report()
      // A new run replaces the saved index and a stopped run's journal: one that the worker
      // would refuse is refused here, before that.
      if (!journal && isPersisting()) {
        const { over, need, available } = tightestPass(
          [mapsWithout(new Set(kept.map((m) => m.uuid)))],
          { ...resolved, streamMaps: true },
          onGpu,
        )
        if (over) throw step.refusal(need, 'depth', available)
      }
      if (kept.length)
        log(
          `${pluralize(kept.length, 'depth map')} of ${nMaps} kept (cameras and settings unchanged); ` +
            `computing ${pluralize(nMaps - kept.length, 'map')}`,
          'info',
          'Dense',
        )
      // What is left to compute, for the time it takes: the geometric pass as it went in the
      // last run on this processor that made both, where one did.
      const mapSizes = mapWork(resolved.maxDim)
      const geomShare = depthGeomShare(choice)
      const unitsLeft = () =>
        depthUnitsLeft(mapSizes, method, {
          phase: journal?.phase,
          saved: journal?.done.map((m) => m.uuid),
          kept: journal?.kept ?? kept.map((m) => m.uuid),
          geomShare,
        })
      const { now, later } = unitsLeft()
      const timeOfRun = timeFor(choice.rates, choice.backend === GPU ? 'gpu' : 'cpu', now + later)
      if (matches)
        log(
          timeOfRun.seconds == null
            ? 'Depth maps: the time of matching is not known yet'
            : `Depth maps: estimated time of matching about ${render(roughDuration(timeOfRun.seconds))}`,
          'info',
          'Dense',
        )
      // A continued run whose stopped part waited for the GPU after lost devices, and that the
      // browser still gives none: it goes on waiting, and says so in place of the notice.
      const stillWaits = matches && !!journal?.gpuAway && !!asked.useGpu && !useGpu && isPersisting()
      const notice =
        matches &&
        !stillWaits &&
        !continued && // told before the crash
        depthNotice({
          method,
          backend: choice.backend,
          reason: choice.reason,
          gpuOff: !asked.useGpu,
          ...timeOfRun,
        })
      if (notice) log(`${render(notice.title)}. ${render(notice.message)}`, 'info', 'Dense')
      // The automatic detail is said before the start. Where the dialog did not show this one
      // (it takes a timing, or what it goes by has changed), or where it does away with saved
      // maps of another detail or size, the user who pressed Run is asked.
      const { settings: before, maps: savedMaps = [] } = savedIndex ?? {}
      const other = before?.quality !== settings.quality || before?.maxDim !== resolved.maxDim
      const replaced = auto && other ? savedMaps.length : 0
      const told =
        auto && (replaced || auto.detail !== shownDetail) ? detailNotice(auto, notice || null, replaced) : notice
      if (told) {
        if (!confirmStart) {
          showToast(told.title, { detail: told.message, kind: 'info', ms: NOTICE_MS })
          if (replaced) log(`Depth maps: ${render(told.message)}`, 'warn', 'Dense')
        } else {
          const answer = await confirmStart(told)
          if (!answer) {
            log('Depth maps: not started', 'info', 'Dense')
            reconStatus.value = 'idle'
            return { declined: true }
          }
          // The other detail was taken: the run is planned again with it.
          if (typeof answer === 'string') {
            const again = { ...step, settings: { ...asked, quality: answer } }
            return runDepthStage(again, onProgress, { region: ofRun, confirmStart, onDetail, chosen: true })
          }
        }
        throwIfCancelled()
      }

      await keepChoice()

      // A continued run reads them back from its journal (`kept`), for pass 2.
      const keptUuids = new Set(journal?.kept ?? kept.map((m) => m.uuid))
      const run = await beginStreamedDepthMaps({
        onWriteFailure: (err) => {
          writeFailure = err
          cancelRun(err.message)
        },
        resume: journal ? (journal.phase === 'pass1' ? journal.done : journal.metas) : kept.length ? kept : null,
      })
      // The progress dialog's step list (core/runSteps.js), now the method is known. An
      // in-memory run (no project storage) filters inside its one pass.
      // The fill of a streamed run is its last step, with the end of the bar: the matching and
      // the filter have the rest.
      const fillShare = run && fillApplies(settings) ? DENSE_TUNING.depthFillShare : 0
      {
        const steps = depthMapSteps({
          geomPass: !!run && settings.geomPass && nMaps > 1,
          filter: !!run && settings.geomConsistency !== false,
          fill: fillShare > 0,
        })
        const from = journal?.phase
        const phase =
          from === 'pass2' || from === 'promote'
            ? 'pass2'
            : from?.startsWith('filter') || from === 'promoteFilter'
              ? 'filter'
              : 'pass1'
        onProgress?.(0, nMaps, msg('progress.label.startingDepth'), 0, phase, steps)
      }
      // The saved index lists only the kept maps from here on: the run overwrites the
      // planes of the others, and a run that stops must not leave an index naming them.
      // A kept map's filled pixels are taken out first, by their marks and whatever the index
      // says, so that the new maps are matched and filtered against measured depths only; the
      // fill is made again after the filter, and until then the index says the maps are in
      // between.
      if (run && kept.length && savedIndex) {
        await run.saveOrMove(() => opfs.commitDepthIndex(run.projectId, { ...savedIndex, maps: kept, fill: 'partial' }))
        // The bar stays at its start: the maps are still to be made.
        const held = (d, t, lbl) => onProgress?.(d, t, lbl, 0)
        await fillSavedDepthMaps(run, { ...settings, flatFill: false }, held)
      }
      // A streamed run keeps a journal while it runs, so a tab that dies (closed, crashed,
      // killed for memory) leaves enough to continue: the maps saved so far and the
      // phase. Phases: pass1 → pass2 (Full method) → promote → filter → promoteFilter.
      let writer = null,
        journalFailure = null // of the last write of the journal
      const writeLimit = (vramBytes) => {
        journal.vramLimit = vramBytes
        writer.touch(journal)
      }
      const continues = !!journal
      // The maps each processor computed, in all passes and, by the journal, in the parts of
      // the run before it was continued: for the run's summary and its last line.
      let made = journal?.made ?? { gpu: 0, cpu: 0 }
      if (run) {
        if (!journal) {
          journal = startJournal({
            stage: 'depth',
            key: runKey(),
            settings: requested,
            total: nMaps,
            phase: 'pass1',
          })
          // Kept maps are saved maps: a run that stops after this continues with them.
          journal.done = kept.map((m) => ({ ...m }))
          journal.kept = kept.map((m) => m.uuid)
          journal.method = method
          journal.maxDim = resolved.maxDim ?? null
          if (auto || chosen) journal.auto = true // its detail was not picked by hand
        }
        if (vramTilePx) journal.vramTilePx = vramTilePx
        if (!stillWaits) delete journal.gpuAway
        const save = async (j) => {
          journalFailure = null
          // As the planes are saved: a full storage waits for the answer to its question.
          await run
            .saveOrMove(() => opfs.saveRunJournal(run.projectId, j))
            .catch((err) => {
              journalFailure = err
              throw err
            })
          // It is on disk: what it lists frees first-pass planes. A release that fails is
          // made up by the promotion after the pass.
          if (j.phase === 'pass2')
            live?.release
              ?.release(j.done.map((m) => m.uuid))
              .catch((err) =>
                log(`Depth maps: a plane stays staged until the pass ends (${err?.message ?? err})`, 'debug', 'Dense'),
              )
        }
        writer = journalWriter(save, {
          intervalMs: settings._journalMs ?? DENSE_TUNING.journalIntervalMs,
          holdAt: settings._holdAt,
        })
        await writer.flush(journal)
        // As at a phase change: a continued run moves planes by the journal it holds.
        if (journalFailure) throw journalFailure
        // `release`: of the first-pass planes, in the geometric pass (depthRelease.js).
        live = { run, journal, writer, staged: [], release: null, region }
        depthGpu.keep(journal.vramLimit, writeLimit)
      }
      // A run that leaves the GPU goes on with the same method on the CPU: said at once, with
      // the time left from the CPU's speed, the profile's or that of its first map there.
      let left = null // why
      let startedOnGpu = onGpu // the pass under way
      let paced = null // the units left as the pace last saw them
      let tellMemory = null // takes the maps of a run that saves none
      const leaving = createGpuLeave({
        step: 'depth',
        source: 'Dense',
        log,
        params: { method },
        timeLeft: (laneRate) =>
          depthTimeMoved({
            left: (laneRate && paced) || unitsLeft(),
            lanes: lanesOf({ ...settings, useGpu: false }),
            moved: startedOnGpu,
            laneRate,
            rates: choice.rates,
          }),
        backTimeLeft: () => {
          const { now, later } = unitsLeft()
          return timeFor(choice.rates, 'gpu', now + later)
        },
      })
      // After a second lost device (ops/depthVram.js) a run whose maps are saved waits on the
      // CPU for the browser to give a GPU again. The first worker computes on the GPU, so its
      // device is the one that counts: it asks between its maps (ops/depthBackend.js
      // gpuIsBack), and is asked from here after a map of another worker of a split pass, which
      // it answers at once where its own maps are done. Once it has a GPU, the workers end
      // their pass after the maps under way, and the rest is a pass on the GPU.
      let waiting = false
      let returned = false // it went back once: another loss keeps it on the CPU
      let offered = false // the first worker has a GPU, which is not yet taken
      let endPass = null // ends the pass under way early
      const wait = (on) => {
        waiting = on
        if (on) journal.gpuAway = true
        else delete journal.gpuAway
        writer.touch(journal)
      }
      const offer = () => {
        if (!waiting || offered) return
        offered = true
        endPass?.()
      }
      // Not waited for: the worker's requests are shared there (gpu/device.js), and one that is
      // never answered holds up nothing here.
      const askFirst = () => {
        if (!waiting || offered) return
        workerDepthGpuAgain(0)
          .then((found) => found.gpu && offer())
          .catch(() => {}) // a Cancel, which the run hears of by itself
      }
      // The rest of the run on the GPU that is back: planned as at its start, within the limit
      // that the lost devices left. Where it does not fit that, the run stays on the CPU.
      const takeGpu = async () => {
        if (!offered) return
        offered = false
        // The other workers of a split pass end their maps first, which takes a while: the
        // device may be lost again meanwhile, and then the run goes on waiting.
        const found = await workerDepthBackend(0, { gpu: true, again: true })
        if (!found.gpu) return
        const { maxTextureDim, adapter } = found
        info = { ...info, maxTextureDim }
        // Those workers hold their photos, which the plan of the pass on the GPU does not
        // count: they go, one that other work keeps busy once that ends.
        endIdleWorkers({ keep: [0], busyToo: true })
        // A continued run that began without a GPU has no limits of one yet.
        if (!depthGpu.limits) {
          depthGpu = await createGpuRunLimits({ useGpu: true, log, source: 'Dense', probe: false, again: true })
          depthGpu.keep(journal.vramLimit, writeLimit)
        }
        const onCpu = settings
        settings = unresolved
        const back = planFor(method, true)
        const fits = !restOn(method, true).over
        wait(false)
        if (!fits) {
          settings = onCpu
          log(
            'Depth maps: the browser gives a GPU again, but the rest of this run does not fit it, so it stays on ' +
              'the CPU',
            'warn',
            'Dense',
            { fallback: true },
          )
          return
        }
        if (back.gpu) depthGpu.leave(back.gpu.room)
        settings = back.resolved
        if (back.vramTilePx !== vramTilePx) {
          vramTilePx = back.vramTilePx
          journal.vramTilePx = vramTilePx
          back.report()
        }
        // A run that began without a GPU names the one that makes its maps from here.
        if (!choice.adapter) {
          const { name } = await machineFor(info.engine, adapter ? { info: adapter } : null)
          choice = { ...choice, adapter: name, reason: REASONS.gpuBack }
        }
        returned = true
        left = null
        leaving.returned()
      }
      if (stillWaits && run) {
        left = 'no-adapter'
        leaving.leave(left, { returns: true })
        wait(true)
      }
      const gpuEvents = {
        // A lost device alone: the run goes on on a new one, within less (ops/depthVram.js).
        gpuLoss: (loss) => depthGpu.lost(loss),
        depthTiles: (tiles) => {
          if (tiles.tilePx === vramTilePx) return
          vramTilePx = tiles.tilePx
          if (journal) {
            journal.vramTilePx = vramTilePx
            writer.touch(journal)
          }
          saySmallerTiles(tiles, depthGpu.limits)
        },
        leftGpu: (cause, returns) => {
          if (left) return
          left = cause
          settings.useGpu = false // a later pass starts on the CPU
          // Without saved maps the pass cannot be ended early: it stays on the CPU.
          const again = !!returns && !!run
          leaving.leave(cause, { returns: again })
          if (again) wait(true)
        },
        gpuBack: offer,
        // Of a run that saves no maps, whose pace is fed by these.
        cpuMap: (units) => tellMemory?.({ units, gpu: false }),
        fallback: (text, level) => log(text, level, 'Dense', { fallback: true }),
      }
      // A map of a streamed run is on disk: the journal lists it, and what computed it.
      const saved = (meta, gpu) => {
        made = gpu ? { ...made, gpu: made.gpu + 1 } : { ...made, cpu: made.cpu + 1 }
        journal.made = made
        journal.done.push(meta)
        writer.touch(journal)
      }
      let inFlight = 1 // the most maps at once
      const phase = journal?.phase ?? 'pass1'
      const order = ['pass1', 'pass2', 'promote', 'filter', 'promoteFilter']
      const reached = (p) => order.indexOf(phase) > order.indexOf(p)
      // The journal reaches the next stage, then a Cancel pressed in the stage before it
      // (between its last worker job and this) stops the run here: a resumed run starts
      // at this stage.
      const setPhase = async (next) => {
        journal.phase = next
        journal.metas = run.metas.map((m) => ({ ...m }))
        journal.done = []
        await writer.flush(journal)
        // What follows changes planes by this phase: with an older one on disk, a continued
        // run would read them as those of the pass before.
        if (journalFailure) throw journalFailure
        throwIfCancelled()
      }
      // The maps still to make (null: every photo's): not those the journal says are
      // saved, nor those of photos that do not see the Region.
      const remaining = (saved) => mapsToMake(inputImages, seeing, saved)
      // A continued run's progress counts the maps already saved.
      // The bar's fraction is of the loop's share (`end`, where the matching ends), so the saved
      // maps count by it too.
      const offset = (before, cb, end) =>
        before && cb
          ? (d, t, lbl, f) => cb(d + before, t + before, lbl, f == null ? f : (before * end + f * t) / (before + t))
          : cb
      // The bar never goes back, so each pass has its own stretch of the matching's part of it,
      // which ends at `loopShare` (core/dense/depthDecision.js depthPassBar). Without it the
      // geometric pass counted from 0 again, and no time left was shown in it.
      const inPass = (phase, loopShare = 1) => {
        const { from, span } = depthPassBar(phase, !!run && settings.geomPass && nMaps > 1)
        const matched = 1 - fillShare
        return (
          onProgress &&
          ((d, t, lbl, f) => onProgress(d, t, lbl, f == null ? f : matched * (loopShare * from + f * span), phase))
        )
      }
      if (continues) {
        const n = journal.phase === 'pass1' ? journal.done.length : nMaps
        log(
          `Continuing the stopped run — ${pluralize(n, 'depth map')} of ${nMaps} already saved` +
            `${journal.phase === 'pass1' ? '' : ` (from step ${journal.phase})`}`,
          'info',
          'Dense',
        )
      }
      let pass1 = { maps: [], summary: null, loopShare: journal?.loopShare ?? 0 }
      const saved1 = new Set(run && phase === 'pass1' ? run.metas.map((m) => m.uuid) : [])
      const refs1 = remaining(saved1)
      // One pass over the maps `refs` (null: every photo's), in more than one part where the
      // run goes back to the GPU in it, each part on what the run has by then.
      const runPass = async (phase, refs, onMap, extra = {}) => {
        const end = pass1.loopShare || (settings.geomConsistency !== false ? DENSE_TUNING.depthLoopShareAtStart : 1)
        const report = inPass(phase, end)
        const parts = []
        for (let rest = refs; ;) {
          await takeGpu()
          throwIfCancelled()
          startedOnGpu = settings.useGpu
          // A part before this one took the sparse input with it.
          if (sparse.n && !sparse.pos.byteLength) sparse = packSparseForDense(cloud.points)
          const gpu = returned ? { ...depthGpu.limits, returned } : depthGpu.limits
          const part = await runDepthMaps(
            inputImages,
            sparse,
            { ...settings, region, gpu, streamMaps: !!run },
            offset(nMaps - (rest?.length ?? nMaps), report, end),
            onMap,
            { ...extra, leftGpu: left, ...(waiting && { awaitGpu: true }), ...(rest ? { refs: rest } : {}) },
            gpuEvents,
            { onEnder: (end) => (endPass = end), onOtherMap: askFirst },
          )
          endPass = null
          parts.push(part)
          if (!part.rest?.length) return joinDepthParts(parts)
          rest = part.rest
        }
      }
      // The time left by the run's own maps, told as they land: in the log now and then, and in
      // the app where a Full run on the GPU turns out to take long.
      const unitsOfMap = new Map(mapSizes.map((m) => [m.uuid, m.pixels * m.sources]))
      const cpuWorkers = lanesOf({ ...settings, useGpu: false })
      const pace = createDepthPace(),
        pacer = createLogPacer()
      const all = unitsLeft() // of the matching, as it starts
      let toldLong = toldBefore || timeOfRun.seconds > DENSE_TUNING.depthLongRunS // before the start
      if (live) live.toldLong = toldLong
      const paces = {} // by pass: the last { gpu, rate }
      // → what takes each map of the pass `phase`, as it begins: { units, gpu }.
      const timeLeftIn = (phase) => {
        const atStart = unitsLeft()
        let made = 0
        return ({ units, gpu }) => {
          // As depthUnitsLeft counts the geometric pass.
          const size = (phase === 'pass2' ? geomShare : 1) * units
          made += size
          // A pass that left the GPU stays on its one worker.
          const lanes = gpu || startedOnGpu ? 1 : cpuWorkers
          const got = pace.landed({ size, ms: performance.now(), of: phase, gpu, lanes })
          if (got) paces[phase] = { gpu, ...got }
          paced = { now: atStart.now - made, later: atStart.later }
          const rest = paced.now + paced.later
          if (!got || !(rest > 0)) return
          // A pass that left the GPU is on one worker, and the next on all of them.
          const moved = !gpu && startedOnGpu
          const { seconds } = depthTimeMoved({
            left: paced,
            lanes: moved ? cpuWorkers : 1,
            moved,
            laneRate: moved ? got.rate : null,
            rates: { cpu: got.rate },
          })
          // The notice of a run that left the GPU, where it had no time to tell.
          if (!gpu && left) leaving.rate(got.rate / lanes)
          if (got.first || pacer.due()) {
            pacer.spoke()
            const by = pluralize(got.maps, 'map')
            log(`Depth maps: ${render(timeText({ seconds }))} of matching left, by ${by} timed`, 'info', 'Dense')
          }
          // By the speed, not the clock, which a computer that sleeps goes on.
          const whole = (all.now + all.later) / got.rate
          if (toldLong || !gpu || method !== 'full' || !(whole > DENSE_TUNING.depthLongRunS)) return
          toldLong = true
          if (live) live.toldLong = true
          const { title, message } = depthLongNotice({ seconds: whole })
          log(`${render(title)}. ${render(message)}`, 'info', 'Dense')
          showToast(title, { detail: message, kind: 'info', ms: NOTICE_MS })
        }
      }
      // A run that saves no maps is told its processor maps after it left the GPU (gpuEvents).
      if (!run) tellMemory = timeLeftIn('pass1')
      const landed = (tell, { uuid, gpu }) => tell({ units: unitsOfMap.get(uuid) ?? 0, gpu })
      if (!reached('pass1') && (!refs1 || refs1.length)) {
        const tell = timeLeftIn('pass1')
        pass1 = await runPass(
          'pass1',
          refs1,
          run
            ? (m, ack) => {
                takePreview(m)
                landed(tell, m)
                const { gpu } = m // not `m`: the write must not keep the map's planes
                run.add(m, (meta) => saved(meta, gpu)).finally(ack)
              }
            : null,
        )
        const { nMaps = 0, gpuMaps = 0 } = pass1.summary ?? {}
        inFlight = pass1.summary?.inFlight ?? 1
        if (!run) made = { gpu: gpuMaps, cpu: nMaps - gpuMaps }
      }
      const { maps, summary: aSummary, loopShare } = pass1
      let stageSummary = aSummary ?? journal?.summary ?? null
      if (run) {
        await run.settled()
        // The maps arrive in the order they were run (along the view graph, and a split
        // run's in finishing order). Keep the input order, so the second pass, the filter
        // and fusion (which keeps the first point per cell) see them as one worker in
        // image order would have written them, and the result depends on neither.
        {
          const at = new Map(inputImages.map((im, k) => [im.uuid, k]))
          run.metas.sort((a, b) => at.get(a.uuid) - at.get(b.uuid))
        }
        if (!reached('pass1')) {
          journal.summary = stageSummary
          journal.loopShare = loopShare
          await setPhase(settings.geomPass && run.metas.length > 1 ? 'pass2' : 'filter')
        }
        // Full method, last stage (ACMP): the geometric-consistency pass over the saved first
        // pass. Its maps are written staged and promoted as their first pass goes unread
        // (depthRelease.js).
        if (settings.geomPass && run.metas.length > 1 && !reached('pass2')) {
          // What the pass reads: of the maps that it makes, the views that the workers choose.
          const viewsOf = new Map(inputImages.map((im, i) => [im.uuid, views.get(i)]))
          live.release = createFirstPassRelease({
            reads: new Map(
              journal.metas.filter((m) => !keptUuids.has(m.uuid)).map((m) => [m.uuid, viewsOf.get(m.uuid)]),
            ),
            promote: (uuids, keys) =>
              run.saveOrMove(() => opfs.promoteStagedDepthPlanes(run.projectId, uuids, 'g', keys)),
          })
          // A continued pass first ends what its journal frees: a tab can die between the
          // removal of a plane and the move of the one that replaces it.
          if (phase === 'pass2') await live.release.release(journal.done.map((m) => m.uuid))
          const entries = await opfs.loadDepthFiles(run.projectId, run.metas)
          const at = new Map(run.metas.map((m, k) => [m.uuid, k]))
          // A continued pass 2 keeps the staged maps its journal lists.
          for (const meta of phase === 'pass2' ? journal.done : []) {
            if (at.has(meta.uuid)) run.metas[at.get(meta.uuid)] = { ...meta }
          }
          // Kept maps are final: pass 2 reads them as neighbours and leaves them as they are.
          const saved2 = new Set([...keptUuids, ...(phase === 'pass2' ? journal.done.map((m) => m.uuid) : [])])
          const refs2 = remaining(saved2)
          const { staged } = live
          const writeEvery = Math.ceil(inputImages.length / DENSE_TUNING.releasesPerPass)
          const stagedAtMost = Math.max(DENSE_TUNING.stagedMapsAtLeast, 2 * writeEvery)
          let stageFailure = null
          // No map after one that cannot be kept, as in the first pass.
          const stageFailed = (err) => {
            if (stageFailure) return
            stageFailure = writeFailure = err
            cancelRun(err.message)
          }
          if (!refs2 || refs2.length) {
            const tell = timeLeftIn('pass2')
            const pass2 = await runPass(
              'pass2',
              refs2,
              (m, ack) => {
                takePreview(m)
                landed(tell, m)
                let laid
                try {
                  laid = serializeDepthMap(m)
                } catch (err) {
                  // Thrown, the worker would wait for an acknowledgement that never comes.
                  ack()
                  stageFailed(err)
                  return
                }
                const { meta, buffers } = laid
                const { uuid, gpu } = m // not `m`: the write must not keep the map's planes
                if (at.has(uuid)) run.metas[at.get(uuid)] = meta
                staged.push(
                  run
                    // The colours are the first pass's, which stay.
                    .saveOrMove(() => opfs.saveStagedDepthPlane(run.projectId, uuid, { ...buffers, rgb: null }))
                    .then(() => {
                      saved(meta, gpu)
                      // The planes that this map frees go once the journal on disk lists it.
                      // Each write is the whole journal: not after every one of very many maps.
                      if (journal.done.length % writeEvery === 0) writer.flush(journal)
                    })
                    .catch(stageFailed)
                    // A disk that falls behind: the worker waits until what this map frees is
                    // gone, or it would fill the disk. Outside saveOrMove, so that the question
                    // about a full storage does not wait for itself.
                    .then(async () => {
                      if (journal.done.length - live.release.placed() <= stagedAtMost) return
                      await writer.flush(journal)
                      await live.release.settled()
                    })
                    .finally(ack),
                )
              },
              { geomFrom: entries },
            )
            inFlight = Math.max(inFlight, pass2.summary?.inFlight ?? 1)
            if (stageSummary && pass2.summary) {
              stageSummary.gpuFallbacks = (stageSummary.gpuFallbacks ?? 0) + (pass2.summary.gpuFallbacks ?? 0)
              journal.summary = stageSummary
            }
          }
          await Promise.all(staged)
          await writer.settled()
          await live.release.settled()
          if (stageFailure) throw stageFailure
          await setPhase('promote')
        }
        if (settings.geomPass && run.metas.length > 1 && !reached('promote')) {
          // Idempotent (a promoted plane has no staged file left), so it can be retried.
          await run.saveOrMove(() =>
            opfs.promoteStagedDepthPlanes(
              run.projectId,
              run.metas.map((m) => m.uuid),
            ),
          )
          await setPhase('filter')
        }
        if (settings.geomConsistency !== false && run.metas.length) {
          if (!reached('filter')) {
            // The depth workers hold their last rasters until a collection that may not
            // come: start the filter on a fresh pool, so they cannot crowd the tab's buffers.
            releaseIdleWorkers()
            // Kept maps were filtered when they were made: only the others are judged,
            // with every map a neighbour.
            const judge = keptUuids.size
              ? new Set(run.metas.filter((m) => !keptUuids.has(m.uuid)).map((m) => m.uuid))
              : null
            stageSummary = await filterSavedDepthMaps(
              run,
              settings,
              stageSummary,
              loopShare,
              progressShare(onProgress, 0, 1 - fillShare, 'filter'),
              judge,
            )
            journal.summary = stageSummary
            await setPhase('promoteFilter')
          }
          // The filtered planes were staged (a filter that stops leaves the maps intact).
          await run.saveOrMove(() =>
            opfs.promoteStagedDepthPlanes(
              run.projectId,
              run.metas.map((m) => m.uuid),
              'f',
            ),
          )
        }
        // Every map, kept or new, is judged against the measured depths of the others; a run
        // that stops here runs the fill again from the measured maps.
        let fill = fillApplies(settings)
        if (fill && run.metas.length) {
          const { complete } = await fillSavedDepthMaps(
            run,
            settings,
            progressShare(onProgress, 1 - fillShare, fillShare, 'fill'),
            inputImages.filter((im) => im.mask),
          )
          // Left out: the next run tries again.
          if (!complete) fill = 'partial'
        }
        await run.commit(settings, { mapsKey: mapsKeyOf(method, resolved, vramTilePx), cameraKeys, region, fill })
        // Both passes by one processor, each long enough to give a time: kept for the next run.
        const { pass1: first, pass2: second } = paces
        const measuredShare = first && second && first.gpu === second.gpu && (geomShare * first.rate) / second.rate
        if (measuredShare && plausibleGeomShare(measuredShare))
          keepGeomShare(choice.key, first.gpu ? 'gpu' : 'cpu', measuredShare)
        // The first pass by the processor it began on, and no map by the other: of enough maps,
        // at Medium's size or a larger one, as smaller maps take longer for each pixel.
        const isPace = first?.maps >= DENSE_TUNING.depthPaceMaps && first.gpu === onGpu && !(made.gpu && made.cpu)
        if (isPace && resolved.maxDim >= Math.min(nativeLong, qualityToMaxDim(BASE_DETAIL, nativeLong)))
          keepDepthPace(choice, first, workOf(method, onGpu))
        await writer.settled()
        await opfs.deleteRunJournal(run.projectId, 'depth').catch(() => {})
      } else {
        depthMaps.value = new Map(maps.map((m) => [m.uuid, m]))
        depthMapsMeta.value = [] // the fresh maps supersede any restored index
        depthMapsRegion.value = region
        for (const m of maps) takePreview(m)
      }
      const anyMade = made.gpu + made.cpu > 0
      // The workers' summary is of the first pass, and of what a continued run still had to do;
      // a device lost after it can change the tile.
      if (stageSummary && anyMade)
        stageSummary = {
          ...stageSummary,
          backend: backendName(made, stageSummary.gpuFallbacks),
          made,
          ...(run && { nMaps: run.metas.length - keptUuids.size, nImages: nMaps - keptUuids.size }),
          ...(vramTilePx && { settings: { ...stageSummary.settings, tilePx: vramTilePx } }),
        }
      depthSummary.value = stageSummary
      // A photo that does not see the Region has no map now: its preview of an earlier run goes.
      for (const photo of inputImages) {
        const im = imgByUuid.get(photo.uuid)
        if (inRun.has(photo.uuid) || !(im?.depth || im?.hasDepthRecord)) continue
        imagesStore.updateDepth(im.id, null, { quiet: true, persistSync: false })
        previews++
      }
      if (previews && isPersisting()) imagesStore.save()
      if (anyMade) {
        const plan = {
          adapter: choice.adapter,
          workers: onGpu ? 1 : lanesOf(settings),
          batch: inFlight,
          tilePx: settings.tilePx,
          reason: choice.reason,
        }
        log(`Depth maps: ${madeText(made, 'maps computed')} (all passes); ${decisionText(plan)}`, 'info', 'Dense')
      }
      log(
        `${pluralize(run ? run.metas.length : maps.length, 'depth map')} computed in ` +
          `${((performance.now() - tRun) / 1000).toFixed(1)} s`,
        'success',
        'Dense',
      )
      reconStatus.value = 'done'
      // In memory only: save before densify can transfer the buffers away (a no-op
      // when the project cannot save, which is why this path exists).
      if (!run) await persistDepthMaps(maps, settings, region)
    } catch (err) {
      // What was computed stays: the journal lists it before the run ends, so that Continue,
      // offered at once after a Cancel, computes only the rest.
      const saveStopped = async () => {
        // Of the second pass too: a map that is being written is not made again.
        await Promise.all([live.run.settled().catch(() => {}), ...live.staged])
        await live.writer.flush(live.journal).catch(() => {})
        await live.release?.settled()
      }
      if (!writeFailure && cancelled(err, 'Depth maps', 'Dense')) {
        if (live) await saveStopped()
        return
      }
      // A compute worker crashed (a WebAssembly trap, in the worker or one of its threads:
      // rare, and not reproducible on demand). The pool has given its slot a fresh worker;
      // stop the run's other jobs, save the journal, and continue once from it, keeping
      // every map already saved. A second crash ends the run as any failure does.
      if (!writeFailure && !continued && live && isWorkerCrash(err)) {
        cancelRun('a compute worker crashed')
        await saveStopped()
        const saved = live.journal.phase === 'pass1' ? live.journal.done.length : live.run.metas.length
        log(
          `Depth maps: a compute worker crashed (${err.message}); continuing on a fresh worker with ` +
            `${pluralize(saved, 'saved depth map')}`,
          'warn',
          'Dense',
        )
        return computeDepthMaps(asked, onProgress, {
          resume: structuredClone(live.journal),
          continued: true,
          region: live.region,
          toldLong: live.toldLong,
        })
      }
      // Of the second pass: nothing is written or moved any more once the run has ended.
      if (writeFailure && live?.staged.length) {
        await Promise.all(live.staged)
        await live.writer.settled()
        await live.release.settled()
      }
      log(`Depth maps failed: ${(writeFailure ?? err)?.message ?? err}`, 'error', 'Dense')
      showRefusal(err)
      reconStatus.value = 'error'
    }
  }

  // Stage A on the pool. On the CPU each map is one single-threaded WASM PatchMatch, so a
  // streamed run splits its images over the workers (core/dense/depthSplit.js), each
  // with its share of the memory budget. A GPU run stays on one worker (the device is
  // the bottleneck), and so does an in-memory run, whose filter needs every map at once.
  // `onMap(map, ack)` takes each streamed map and calls `ack` once it is saved; null
  // for an in-memory run. A worker keeps at most DENSE_TUNING.depthMapsUnsaved maps
  // unsaved and waits for the acks beyond that: a disk slower than the maps (the last
  // maps of a film block at High, raster cache warm) otherwise queued 0.6 GB per map
  // on the page until the tab's buffer pool ran out.
  // `extra.refs` (indices into `images`) computes only those maps, every image still a
  // candidate source view: how a run continues after a tab died (core/runJournal.js).
  // A streamed run hands `onEnder` what ends it early: the workers start no further map, and
  // the result's `rest` are the images of the maps not made. Only the first worker waits for a
  // GPU (`extra.awaitGpu`); `onOtherMap` is told of each map of another one.
  async function runDepthMaps(images, sparse, settings, onProgress, onMap, extraIn = {}, events = {}, control = {}) {
    const { refs: only = null, ...extra } = extraIn
    const n = only ? only.length : images.length
    const onLog = (m, l, c) => log(m, l, c ?? 'Dense')
    const runToken = crypto.randomUUID()
    const onEventFor = (w) => (ev, args) => {
      if (ev === 'map' && onMap) {
        onMap(args[0], () => workerDepthAck(`${runToken}:${w}`, w).catch(() => {}))
        if (w) control.onOtherMap?.()
      } else events[ev]?.(...args)
    }
    const withAck = (s, w) => (onMap ? { ...s, ackToken: `${runToken}:${w}` } : s)
    const stopOn = (w) => workerDepthStop(`${runToken}:${w}`, w).catch(() => {}) // the run ended
    const { workers, perWorkerBytes, budget } =
      onMap && !settings.useGpu ? cpuDepthWorkers(images, n, settings) : { workers: 1 }
    if (workers > 1) reserveFor({ step: 'depth', bytes: workers * perWorkerBytes })
    if (onMap) control.onEnder?.(() => Array.from({ length: workers }, (_, w) => stopOn(w)))
    if (workers === 1) {
      return workerComputeDepthMaps(
        { images, sparse, ...(only ? { refs: only } : {}), settings: withAck(settings, 0), ...extra },
        {
          worker: 0,
          // The first of the Full method's passes keeps the sparse inputs: the geometric
          // pass (extra.geomFrom) sends them again, and that last run may transfer them.
          transfer: settings.geomPass && !extra.geomFrom ? [] : sparseInputTransfer(sparse),
          onLog,
          onEvent: onEventFor(0),
          onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f),
        },
      )
    }
    log(
      `Depth maps: on the CPU, split over ${workers} workers (${formatBytes(budget / workers)} of the ` +
        `memory budget each)`,
      'info',
      'Dense',
    )
    const chunks = contiguousChunks(n, workers).map((c) => (only ? c.map((k) => only[k]) : c))
    // Every worker picks its backend the same way: the first says which, not every one.
    const onLogOf = (w) => (w === 0 ? onLog : (m, l, c) => SAME_ON_EVERY_WORKER.test(m) || onLog(m, l, c ?? 'Dense'))
    const counts = new Array(workers).fill(0),
      fractions = new Array(workers).fill(0)
    const t0 = performance.now()
    // Each worker gets its own copy of the sparse inputs (no transfer: there are several).
    const parts = await Promise.all(
      chunks.map((refs, w) =>
        workerComputeDepthMaps(
          {
            images,
            sparse,
            refs,
            split: true,
            settings: withAck({ ...settings, memBudgetBytes: budget / workers }, w),
            ...extra,
            ...(w && { awaitGpu: false }),
          },
          {
            worker: w,
            onLog: onLogOf(w),
            onEvent: onEventFor(w),
            onProgress: (d, t, lbl, f) => {
              counts[w] = d
              fractions[w] = f
              onProgress?.(
                counts.reduce((x, y) => x + y, 0),
                n,
                lbl,
                fractions.reduce((x, y) => x + y, 0) / workers,
              )
            },
          },
        ),
      ),
    ).catch((err) => {
      cancelRun(String(err?.message ?? err))
      throw err
    })
    // In image order, as one worker would take them.
    const rest = parts.flatMap((p) => p.rest ?? []).sort((a, b) => a - b)
    return {
      maps: [],
      summary: mergeDepthSummaries(parts, { totalMs: performance.now() - t0, nImages: n }),
      perImage: parts.flatMap((p) => p.perImage ?? []),
      loopShare: parts.reduce((x, p) => x + p.loopShare, 0) / workers,
      ...(rest.length && { rest }),
    }
  }

  // The fill of clipped surfaces (core/dense/flatFill.js) over a run's saved maps, after the
  // filter: each map's fill is found, then judged against the measured depths of the others,
  // and only when every map is judged are the maps rewritten. A map's planes are written in
  // place, its costs (which carry the mark of a filled pixel) before its depths, so a run that
  // stops at any moment leaves no filled depth unmarked, and the next one makes the fill again
  // from the measured depths. Where the fill does not apply (`flatFill` off) an earlier one
  // goes. `masked`: the records of the photos that have a mask, whose masked pixels stay empty.
  // The maps are computed by now, so a fill that does not fit the memory, or fails, is left
  // out with a notice and the maps are kept; taking a fill out is not, as the run's next maps
  // are matched against what stays. → { complete (false: left out), changed (a map was
  // rewritten) }
  async function fillSavedDepthMaps(run, settings, onProgress, masked = []) {
    const wanted = fillApplies(settings)
    const metaByUuid = new Map(run.metas.map((m) => [m.uuid, m]))
    const nameByUuid = new Map(images.value.map((im) => [im.uuid, im.name]))
    const entries = (await opfs.loadDepthFiles(run.projectId, run.metas)).map((e) => ({
      ...e,
      name: nameByUuid.get(e.uuid),
    }))
    const n = entries.length
    const pixels = run.metas.reduce((m, x) => Math.max(m, x.width * x.height), 0)
    const poolBudget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    const budget = bigArrayCaps().wasm && settings.ramBudgetBytes > 0 ? settings.ramBudgetBytes : poolBudget
    const views = DENSE_TUNING.filterMaxViews > 0 ? Math.min(n - 1, DENSE_TUNING.filterMaxViews) : n - 1
    const sizes = { n, views, budget, poolSize: POOL_SIZE, mapsPerWorker: DENSE_TUNING.filterMapsPerWorker }
    // Where the filter takes the views one at a time, no measured plane is kept here either.
    const { byView } = filterSplit({ ...sizes, planeBytes: 4 * pixels })
    let split = null
    // The plan with `fillBytes` of found fills, reserved; false: it does not fit.
    const planned = (fillBytes) => {
      split = fillPlan({ ...sizes, pixels, byView, fillBytes })
      if (!wanted) split ??= { workers: 1, cacheBytes: 0, bytes: 0 }
      return !!split && (!wanted || reserveFor({ step: 'depth', bytes: split.bytes }))
    }
    let changed = false,
      writeFailure = null
    const leftOut = (reason) => {
      log(`Fill clipped surfaces left out, the depth maps are kept: ${reason}`, 'warn', 'Dense')
      showToast(msg('depthMaps.notice.fillLeftOut.title'), {
        detail: msg('depthMaps.notice.fillLeftOut.message'),
        kind: 'info',
        ms: NOTICE_MS,
      })
      return { complete: false, changed }
    }
    const tooLarge = () => leftOut(`it does not fit the memory budget (${formatBytes(budget)})`)
    // The fill sweeps the maps three times (found, judged, written): one fraction over them.
    const report = (sweep, done, total) =>
      onProgress?.(done, total, msg('progress.label.fillingSurfaces'), (sweep + done / Math.max(1, total)) / 3)
    // One call of the fill over the maps `refs`, split over the workers; → its parts.
    const call = (sweep, refs, inputOf, onEvent) => {
      const done = []
      const chunks = contiguousChunks(refs.length, Math.min(split.workers, Math.max(1, refs.length)))
      return Promise.all(
        chunks.map((chunk, w) => {
          const own = chunk.map((k) => refs[k])
          return workerFillDepthMaps(
            { maps: entries, settings, refs: own, ...inputOf(own) },
            {
              worker: w,
              onEvent,
              onProgress: (d) => {
                done[w] = d
                const sum = done.reduce((x, y) => x + (y ?? 0), 0)
                report(sweep, sum, refs.length)
              },
            },
          )
        }),
      )
    }
    try {
      if (!planned(0)) return tooLarge()
      const counts = emptyFillCounts()
      const found = new Array(n).fill(null)
      const all = entries.map((_, i) => i)
      report(0, 0, n)
      for (const part of await call(0, all, () => ({ images: masked })))
        for (const map of part.found) {
          found[map.index] = map
          addFillCounts(counts, { refused: map.refused })
        }
      const fills = found.map((m) => m.fills)
      // A filled pixel is held as its place and its depth.
      if (!planned(8 * fills.flat().reduce((sum, f) => sum + f.pixels.length, 0))) return tooLarge()
      const filled = Uint8Array.from(found, (m) => (m.filled ? 1 : 0))
      const work = all.filter((i) => found[i].fills.length || found[i].filled)
      const judged = new Array(n).fill(null)
      // A worker is sent the fills of its own maps and of those they can be judged by.
      const shareOf = (refs) => ({
        found: Object.fromEntries(fillNeighbours(refs, run.metas, fills).map((i) => [i, { fills: fills[i] }])),
        filled,
        cacheBytes: split.cacheBytes,
      })
      let held = 0
      for (const part of await call(1, work, shareOf)) {
        held = Math.max(held, part.peakPlaneBytes)
        for (const map of part.judged) {
          judged[map.index] = { ...map, filled: found[map.index].filled }
          addFillCounts(counts, map)
        }
      }
      if (held > 0)
        log(
          `Fill clipped surfaces: judging held at most ${formatBytes(held)} of measured depth a worker ` +
            `(≤${formatBytes(split.cacheBytes)} cache, ${pluralize(split.workers, 'worker')}` +
            `${byView ? ', one view at a time' : ''})`,
          'info',
          'Dense',
        )
      // One map at a time on each worker, the next once the last is on disk.
      const writes = []
      const onEvent = (ev, [f]) => {
        if (ev !== 'filled') return
        changed = true
        Object.assign(metaByUuid.get(f.uuid), f.coverage)
        const marks = { cost: f.cost, ...(f.nrm && { nrm: f.nrm }) }
        writes.push(
          run
            .saveOrMove(() => opfs.saveDepthPlane(run.projectId, f.uuid, marks))
            .then(() => run.saveOrMove(() => opfs.saveDepthPlane(run.projectId, f.uuid, { depth: f.depth })))
            .catch((err) => {
              if (writeFailure) return
              writeFailure = err
              cancelRun(err.message)
            }),
        )
      }
      let written = 0
      await Promise.all(
        contiguousChunks(work.length, Math.min(split.workers, Math.max(1, work.length))).map(async (chunk, w) => {
          for (const k of chunk) {
            const i = work[k]
            await workerFillDepthMaps(
              { maps: entries, settings, refs: [i], judged: { [i]: judged[i] } },
              { worker: w, onEvent },
            )
            await Promise.all(writes)
            if (writeFailure) return
            report(2, ++written, work.length)
          }
        }),
      )
      if (writeFailure) throw writeFailure
      // The end, also where no map had anything to judge or to write.
      report(2, n, n)
      logFlatFill((m, level) => log(m, level, 'Dense'), counts)
    } catch (err) {
      throwIfCancelled()
      if (writeFailure) throw writeFailure
      if (!wanted || isAbort(err)) throw err
      return leftOut(err?.message ?? String(err))
    }
    return { complete: true, changed }
  }

  // The fill over saved maps that are all kept: nothing else of them changes. `saved`: their
  // index; `index`: what the new one says besides the maps. → whether a map was rewritten.
  async function fillKeptMaps(kept, settings, onProgress, { saved, masked, index }) {
    const run = await beginStreamedDepthMaps({ resume: kept })
    let done = false
    try {
      // Before the first map is rewritten: no run takes the old word for what they hold.
      await run.saveOrMove(() => opfs.commitDepthIndex(run.projectId, { ...saved, maps: kept, fill: 'partial' }))
      const { complete, changed } = await fillSavedDepthMaps(run, settings, onProgress, masked)
      if (changed)
        log(
          `All ${pluralize(kept.length, 'depth map')} kept; only their filled surfaces were ` +
            `${fillApplies(settings) ? 'made' : 'removed'}`,
          'success',
          'Dense',
        )
      await run.commit(settings, { ...index, fill: complete ? fillApplies(settings) : 'partial' })
      done = true
      return changed
    } finally {
      // A run that stopped or failed leaves the maps as they are on disk, listed again.
      if (!done) await loadDepthIndexIntoMeta()
    }
  }

  // The cross-view filter over a streamed run's saved maps: the worker reads them on
  // demand and returns each filtered depth plane, which is written back over the
  // unfiltered one (the worker has judged every map before the first comes back).
  // Folds the filter's numbers into the Stage A summary, as the in-memory pass does.
  // `judge` (a Set of uuids, or null for every map): the maps filtered; all are neighbours.
  async function filterSavedDepthMaps(run, settings, stageSummary, from, onProgress, judge = null) {
    const metaByUuid = new Map(run.metas.map((m) => [m.uuid, m]))
    const nameByUuid = new Map(images.value.map((im) => [im.uuid, im.name]))
    const entries = (await opfs.loadDepthFiles(run.projectId, run.metas)).map((e) => ({
      ...e,
      name: nameByUuid.get(e.uuid),
    }))
    // Each rewrite is handled as it is queued (see beginStreamedDepthMaps): the first
    // that fails (storage full) stops the workers and fails the stage with its message.
    const writes = []
    let writeFailure = null
    const onEvent = (ev, [f]) => {
      if (ev !== 'filtered') return
      const meta = metaByUuid.get(f.uuid)
      if (meta) Object.assign(meta, f.coverage)
      writes.push(
        run
          .saveOrMove(() => opfs.saveStagedDepthPlane(run.projectId, f.uuid, { depth: f.depth }, 'f'))
          .catch((err) => {
            if (writeFailure) return
            writeFailure = err
            cancelRun(err.message)
          }),
      )
    }
    // References are judged independently against the unfiltered planes, so the maps
    // split over the pool in contiguous chunks (neighbouring captures share candidate
    // views, which keeps each worker's cache warm) give the single run's verdicts.
    const n = entries.length
    const own = judge ? entries.map((_, i) => i).filter((i) => judge.has(entries[i].uuid)) : null
    // Memory, not only the map count, bounds the split: each reference is judged with
    // all its candidate views resident at once (core/dense/geomFilter.js), up to
    // DENSE_TUNING.filterMaxViews depth planes. 3 workers at High on 58 film maps (27 MP, 108 MB a plane)
    // filled the tab's buffer pool in 35 s. Where one worker cannot hold that, it takes the
    // views one at a time (core/dense/depthSplit.js filterSplit). The judging reads go into
    // wasm memory (depthFileReader.js `local`), so the whole limit holds them where it exists.
    const planeBytes = run.metas.reduce((m, x) => Math.max(m, 4 * x.width * x.height), 0)
    const poolBudget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    const budget = bigArrayCaps().wasm && settings.ramBudgetBytes > 0 ? settings.ramBudgetBytes : poolBudget
    const views = DENSE_TUNING.filterMaxViews > 0 ? Math.min(n - 1, DENSE_TUNING.filterMaxViews) : n - 1
    const { workers, byView, perWorker } = filterSplit({
      n: own ? own.length : n,
      views,
      planeBytes,
      budget,
      poolSize: POOL_SIZE,
      mapsPerWorker: DENSE_TUNING.filterMapsPerWorker,
    })
    log(
      `Depth filter: ${pluralize(workers, 'worker')} (up to ${formatBytes(perWorker)} each, budget ${formatBytes(budget)})` +
        (byView
          ? `; ${pluralize(views, 'candidate view')} of ${formatBytes(planeBytes)} a map do not fit one worker at once, so each reference takes them one at a time`
          : ''),
      'info',
      'Dense',
    )
    reserveFor({ step: 'depth', bytes: workers * perWorker })
    let stats, ms
    // Judging a subset goes through the split path (judge, then apply), on one worker too.
    if (workers === 1 && !own) {
      ;({ stats, ms } = await workerFilterDepthMaps(
        { maps: entries, settings, from, byView },
        {
          onLog: (m, l, c) => log(m, l, c ?? 'Dense'),
          onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f),
          onEvent,
        },
      ))
    } else {
      const t0 = performance.now()
      const fractions = new Array(workers).fill(from),
        counts = new Array(workers).fill(0)
      const chunks = own
        ? contiguousChunks(own.length, workers).map((c) => c.map((k) => own[k]))
        : contiguousChunks(n, workers)
      const parts = await Promise.all(
        chunks.map((refs, w) =>
          workerFilterDepthMaps(
            { maps: entries, settings, from, refs, workers, byView },
            {
              worker: w,
              onLog: (m, l, c) => log(m, l, c ?? 'Dense'),
              onEvent,
              onProgress: (d, t, lbl, f) => {
                fractions[w] = f
                counts[w] = d
                onProgress?.(
                  counts.reduce((x, y) => x + y, 0),
                  own ? own.length : n,
                  lbl,
                  fractions.reduce((x, y) => x + y, 0) / workers,
                )
              },
            },
          ),
        ),
      )
      stats = new Array(n)
      const totals = emptyFilterTotals()
      let loads = 0,
        hits = 0,
        nCand = 0
      parts.forEach((p, w) => {
        for (const i of chunks[w]) stats[i] = p.stats[i]
        for (const k of Object.keys(totals)) totals[k] += p.totals[k]
        loads += p.loads
        hits += p.hits
        nCand += p.nCand
      })
      // Every map is judged now; only now may any of them be rewritten.
      await Promise.all(
        chunks.map((refs, w) =>
          workerFilterDepthMaps(
            {
              maps: entries,
              settings,
              apply: { refs, masks: parts[w].masks, stats: refs.map((i) => parts[w].stats[i]) },
            },
            { worker: w, onEvent, transfer: parts[w].masks.map((m) => m.buffer) },
          ),
        ),
      )
      ms = performance.now() - t0
      const cfg = filterConfig(filterSettings(settings))
      if (n >= 2 && cfg.minConsistent > 0)
        logFilterCache(log, { nMaps: n, nCand, loads, hits, cacheBytes: parts[0].cacheBytes, cull: cfg.cull, workers })
      logFilterTotals(log, totals, n, cfg)
      const marginal = entries
        .map((e, i) => ({ e, s: stats[i] }))
        .filter(({ s }) => s && s.considered > 0 && s.keptPct < 1)
      if (marginal.length) {
        const names = marginal
          .slice(0, 12)
          .map(({ e, s }) => `${e.name || e.uuid} ${s.keptPct.toFixed(1)}%`)
          .join('; ')
        log(
          `Depth filter: ${pluralize(marginal.length, 'marginal map')} kept <1% after cross-view filtering — ` +
            `${names}${marginal.length > 12 ? `; +${marginal.length - 12} more` : ''}. ` +
            'They stay saved (the orthophoto can use them) but add little to the dense cloud.',
          'warn',
          'Dense',
        )
      }
      log(
        `Depth filter: cross-view consistency in ${(ms / 1000).toFixed(1)}s on ${workers} workers ` +
          `(streamed from saved maps; judging ${(Math.max(...parts.map((p) => p.judgeMs)) / 1000).toFixed(1)}s in the slowest)`,
        'info',
        'Dense',
      )
      onProgress?.(n, n, msg('progress.label.depthDone'), 1)
    }
    await Promise.all(writes)
    if (writeFailure) throw writeFailure
    const kept = stats.filter(Boolean).map((s) => s.keptPct)
    const sorted = [...kept].sort((a, b) => a - b)
    return (
      stageSummary && {
        ...stageSummary,
        geomFilterMs: ms,
        geomFilterMedianKeptPct: sorted.length ? sorted[Math.round(0.5 * (sorted.length - 1))] : null,
        geomFilterMinKeptPct: sorted.length ? sorted[0] : null,
        geomFilterMarginalMaps: kept.filter((v) => v < 1).length,
      }
    )
  }

  return {
    computeDepthMaps,
    depthCameraKeys,
    depthPhotoCount,
    warnPhotosLeftOut,
    filterSavedDepthMaps,
    keptDepthDetail,
    previewDepthDetail,
  }
}
