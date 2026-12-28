import {
  readDepthFiles,
  readDepthOnly,
  readDepthAndCost,
  readDepthCostMap,
  readDepthCrop,
} from '../../core/dense/depthFileReader.js'
import {
  depthRunViews,
  depthRasterMasked,
  scaleK,
  resolveViewSelection,
  fuseDepthMaps,
  fuseDepthMapsStreamed,
  filterDepthMapsGeometric,
  filterDepthMapsGeometricStreamed,
  applyPackedMask,
  geomFilterLoopShare,
  autoBestK,
  filterSettings,
  depthMapSettings,
} from '../../core/dense/mvs.js'
import { decodePlane, depthCodes, depthCoverage } from '../../core/dense/depthMapCodec.js'
import { FUSION_PLAN_SHARE, fusionPrepassSteps } from '../../core/dense/fusionPlan.js'
import { hasDistortion } from '../../core/sfm/distortion.js'
import { fisheyeCanvas } from '../../core/products/undistort.js'
import { isGpuAvailable, ensureDevice } from '../gpu/device.js'
import { takeGpuTimes, takeGpuTimesNow } from '../gpu/gpuTiming.js'
import { keepSourcePlanes, watchRetries } from '../gpu/depthMapGpu.js'
import {
  projectDensePeakBytes,
  workingPixels,
  keptPhotoBytes,
  depthHelperBytes,
  depthRunExtras,
  formatBytes,
  DEFAULT_BUDGET_BYTES,
  streamedRetainedMaps,
  depthMapsUnsavedFor,
  depthRasterBytes,
  peakLiveRasterBytes,
} from '../../core/dense/memBudget.js'
import { depthRunOrderFor } from '../../core/dense/depthOrder.js'
import { pluralize } from '../../core/textFormat.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { joinCloudParts } from '../../core/dense/cloudParts.js'
import { createRasterCache, createKeptRasters, gridScale, paddedK } from './depthRasters.js'
import { createDepthHelpers } from './depthHelpers.js'
import { chooseDepthBackend, warmUpDepthBackend, depthMapOnBackend } from './depthBackend.js'
import { createDepthVram } from './depthVram.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { memoryRefusal } from '../../core/memLedger.js'

// Dense MVS ops (Stage A depth maps + Stage B fusion). `rasterize` (OffscreenCanvas
// pixel decode) is injected. computeDepthMaps runs Stage A's loop; its parts are
// depthRasters.js (the rasters in the pinhole frame and their cache), depthBackend.js
// (GPU or CPU, one map with its fallbacks and the slow-GPU probe), depthMapFinish.js
// (a finished map's filtering, preview and log line) and depthHelpers.js (where the
// preparation and the finishing run).

export function makeDenseOps({ rasterize }) {
  // Saved-map acks per streamed run (`settings.ackToken`), from the page's depthAck:
  // { acked, wake } — the run waits while too many of its maps are unsaved.
  const acks = new Map()
  function depthAck([token]) {
    const a = acks.get(token) ?? { acked: 0, wake: null }
    a.acked++
    acks.set(token, a)
    a.wake?.()
    return { result: a.acked }
  }
  async function untilSaved(token, streamed, limit = DENSE_TUNING.depthMapsUnsaved) {
    const a = acks.get(token) ?? acks.set(token, { acked: 0, wake: null }).get(token)
    while (streamed - a.acked > limit) await new Promise((r) => (a.wake = r))
    a.wake = null
  }

  // Stage A — Build Depth Maps. Rasterises each registered image (and its source
  // neighbours), runs PatchMatch MVS, and returns one depth map per reference image
  // (raw depth/cost planes + colours for fusion, plus a display PNG). Pure compute
  // lives in core/dense/mvs.js; pixel decoding is worker-only (OffscreenCanvas).
  // Whether this worker's depth maps would run on the GPU (the same test as
  // computeDepthMaps), so the store keeps a GPU run on one worker and splits a CPU run
  // over the pool. The main thread cannot tell: headless Chrome, for one, exposes
  // navigator.gpu with no adapter, and a worker's adapter can differ from the page's.
  async function depthBackend() {
    const device = isGpuAvailable() ? await ensureDevice() : null
    return { result: { gpu: !!device, maxTextureDim: device?.limits?.maxTextureDimension2D ?? null } }
  }

  // The first pass's photos, for the geometric pass that follows it on this worker.
  const keptRasters = createKeptRasters()

  // A run that throws leaves no ack entry behind (the success path deletes it too), nor
  // its helper workers.
  async function computeDepthMaps(args, ctx) {
    const cleanups = []
    try {
      return await runDepthMaps(args, ctx, cleanups)
    } catch (err) {
      keptRasters.clear() // no geometric pass follows a pass that failed
      throw err
    } finally {
      for (const cleanup of cleanups) cleanup()
      const token = args?.[0]?.settings?.ackToken
      if (token) acks.delete(token)
    }
  }
  async function runDepthMaps([input], { emit }, cleanups) {
    takeGpuTimesNow() // passes of an earlier job are not this run's
    // `sparse`: the packed sparse model (core/dense/sparseInput.js), transferred.
    // `refs`: the indices of `images` this call computes (default all). A run split over
    // the pool (core/dense/depthSplit.js) gives each worker every image, so source views
    // are chosen among all cameras as in a single run, and its own share to compute.
    const { images, sparse, settings = {} } = input
    // The maps to compute, in image order; reordered below to hold fewer rasters at once.
    let order = input.refs ?? images.map((_, i) => i)
    // Every knob through the engine-boundary checks (core/dense/mvs.js depthMapSettings):
    // a blank / non-finite / out-of-range value takes its default.
    const {
      maxDim,
      maxSources: maxSourcesReq,
      minAngleDeg,
      window,
      iterations,
      bestK,
      speckleFilter,
      filterRadius,
      filterRelTol,
      coarseLong,
      // Resolved here (not left to the filter's own defaults) so the run record below
      // states the values the filter actually used, also for a recipe saved before a knob existed.
      geomConsistency,
      maxGeomCost,
      minConsistent,
      minNcc,
      minGeomAngleDeg,
      // Stream each finished map to the caller ('map' event, planes transferred) instead
      // of holding all of them to the end; the caller then runs the cross-view filter
      // over the saved maps (filterDepthMaps below). Holding every map was 23 B/px ×
      // every image in this worker and again on the page — the preflight refused
      // quarry (347 images) at Medium.
      streamMaps,
    } = depthMapSettings(settings)
    // The GPU kernel packs sources into a fixed MAX_SRC=16 array and silently drops
    // any beyond that (depthMapGpu.js), while the WASM path + the first-image A/B
    // validation use every source. Clamp here so both backends see the same source
    // count — otherwise >16 sources makes GPU vs WASM diverge and trips a spurious
    // A/B RMS warning.
    const maxSources = Math.min(16, maxSourcesReq)
    // Auto best-K per image (Step 3) when the user hasn't overridden it: derive from
    // that image's source count (clamp(ceil(nSources/2),1,4)) rather than a fixed 3.
    const autoBestKMode = !(bestK > 0)
    // Tiles (core/dense/depthMap.js planDepthRun, set by the store): a map past the GPU's
    // texture side or its share of the budget runs tile by tile.
    let tilePx = Number.isInteger(settings.tilePx) && settings.tilePx > 0 ? settings.tilePx : 0
    // A map past the tab's buffer share (planDepthRun): its tiled planes in this worker's
    // wasm memory and its finished planes in shared memory, outside the pool.
    const wasmPlanes = settings.wasmPlanes === true && tilePx > 0 && streamMaps

    const t0 = performance.now()
    const share = input.refs
      ? `${order.length} of ${images.length} images on this worker`
      : pluralize(images.length, 'image')
    emit('log', [
      `Depth maps: ${share} — working ≤${maxDim}px${tilePx ? ` in tiles of ${tilePx} px` : ''}, ` +
        `≤${maxSources} sources (best-${autoBestKMode ? 'auto' : bestK}), window ${window} (${2 * window + 1}×${2 * window + 1}), ` +
        `${iterations} PatchMatch iters`,
      'info',
      'Dense',
    ])

    // Backend selection: opt into the (experimental) WebGPU path with settings.useGpu
    // (depthBackend.js); `bk.backend` can still flip to WASM mid-run on a GPU error.
    const bk = await chooseDepthBackend(settings, emit)
    {
      const vs = resolveViewSelection(settings.viewSelection, !!bk.backend)
      emit('log', [
        `Depth maps: view selection ${vs === 'acmh' ? 'ACMH (adaptive checkerboard, joint view selection)' : 'best-K'}` +
          `${(settings.viewSelection ?? 'auto') === 'auto' ? ' (auto for this backend)' : ''}`,
        'info',
        'Dense',
      ])
    }
    // Stage A run record. `bk.backend` above can flip to WASM mid-run on a GPU error, so
    // the record tracks what was *requested*, what it started on, and how many images
    // fell back — "all 86 maps remained on GPU" is a question
    // unanswerable from a summary that only reports the final value.
    // The CPU path runs each map on the threaded build's pool (all cores but one) when the
    // store gave this run one worker for it (DENSE_TUNING.cpuDepthThreads); a split run
    // (`split`, its share in `refs`) keeps one thread per worker. A continued run's
    // `refs` alone, on one worker, keeps the threads.
    const cpuThreads =
      !input.split && (settings.cpuDepthThreads ?? DENSE_TUNING.cpuDepthThreads)
        ? Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1)
        : 0
    if (!bk.backend && cpuThreads) emit('log', [`Depth maps: up to ${cpuThreads} threads per map`, 'info', 'Dense'])
    const perImage = [] // { ms, coveragePct, costMedian }

    // Pre-flight memory budget (Step 5): project the peak allocation and refuse to
    // start when it exceeds the budget, rather than letting the browser OOM-kill the
    // tab mid-run (Safari can't be observed or intercepted). Working dims from each
    // image's own size (maxDim² when unknown); source count uses maxSources.
    const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    // With wasm planes the whole run is held to the RAM limit and its buffers to `budget`.
    const ramBudget = wasmPlanes && settings.ramBudgetBytes > budget ? settings.ramBudgetBytes : budget
    // Each map's source views, chosen once (they also drive the raster cache's
    // refcounts, so it drops a raster the moment no later map needs it), and the rasters
    // each map reads, which the pre-flight replays to charge those held at once.
    const {
      views: srcUuidsByImg,
      uses: usesInOrder,
      index: sparseIndex, // image → the points it sees, once per run
    } = depthRunViews({ images, sparse, order, maxSources, minAngleDeg })
    // A fisheye's widened canvas (undistortRaster) at the photo's working scale, for every
    // image (a source may be outside this worker's share of the maps).
    const workPixels = images.map((im) => {
      const px = workingPixels(im.width, im.height, maxDim)
      const c = !im.fid && !hasDistortion(im.selfCal) ? fisheyeCanvas(im.K, im.dist, im.width, im.height) : null
      return c ? Math.round((px * (c.width * c.height)) / (im.width * im.height)) : px
    })
    // The order the maps run in: along the view graph where that holds fewer rasters at
    // once (core/dense/depthOrder.js). Each map is the same whenever it runs, and the maps
    // are handed back in image order.
    const { perm, uses: rasterUses } = depthRunOrderFor(images, usesInOrder)
    const imageOrder = order
    order = perm.map((k) => imageOrder[k])
    if (perm.some((k, j) => k !== j)) {
      const bytes = depthRasterBytes(
        workPixels,
        images.map((im) => !!im.grey),
        images.map(depthRasterMasked),
      )
      emit('log', [
        `Depth maps: run along the view graph, at most ${formatBytes(peakLiveRasterBytes(bytes, rasterUses))} ` +
          `of photos held at once (${formatBytes(peakLiveRasterBytes(bytes, usesInOrder))} in image order)`,
        'info',
        'Dense',
      ])
    }
    // What a kernel call holds on the GPU, within the device's limits and the run's GPU
    // memory: smaller tiles, or the CPU (core/vramPlan.js). A set tile holds too.
    const largestAt = workPixels.indexOf(Math.max(0, ...workPixels))
    const { width: nativeW, height: nativeH } = images[largestAt] ?? {}
    const scale = Math.min(1, maxDim / Math.max(nativeW, nativeH))
    const vram = createDepthVram({
      bk,
      gpu: settings.gpu,
      map: {
        width: scale > 0 ? Math.round(nativeW * scale) : maxDim,
        height: scale > 0 ? Math.round(nativeH * scale) : maxDim,
        tileOverlap: DENSE_TUNING.depthTileOverlap,
        sources: maxSources,
        acmh: resolveViewSelection(settings.viewSelection, true) === 'acmh',
        prior: !!settings.planarPrior,
        geom: !!settings.geomPass,
      },
      tilePx,
      emit,
    })
    vram.fit()
    tilePx = vram.tilePx
    const startedOnGpu = !!bk.backend
    // The finished maps that may wait unsaved on the page (a map's planes, 15 B/px).
    const unsavedLimit = depthMapsUnsavedFor(15 * Math.max(0, ...workPixels))
    const proj = projectDensePeakBytes({
      nImages: order.length,
      maxDim,
      nSources: maxSources,
      backend: bk.backend ? 'gpu' : 'wasm',
      pixels: workPixels,
      grey: images.map((im) => !!im.grey),
      masked: images.map(depthRasterMasked),
      rasterUses,
      retainedMaps: streamMaps ? streamedRetainedMaps(unsavedLimit) : order.length,
      // The in-memory cross-view filter below; streamed maps are filtered by its own pass.
      filterMaps: geomConsistency && !streamMaps ? order.length : 0,
      planarPrior: !!settings.planarPrior,
      geomPass: !!settings.geomPass,
      geomCacheMaps: DENSE_TUNING.geomDepthCache,
      tilePx: tilePx,
      tileOverlap: DENSE_TUNING.depthTileOverlap,
      wasmPlanes,
    })
    const over = proj.total > ramBudget || proj.pool > budget
    emit('log', [
      `Projected peak memory ≈ ${formatBytes(proj.total)} ` +
        `(store ${formatBytes(proj.store)} + raster ${formatBytes(proj.raster)}` +
        `${proj.gpu ? ` + GPU ${formatBytes(proj.gpu)}` : ''}${proj.filter ? ` + filter masks ${formatBytes(proj.filter)}` : ''}` +
        `${proj.method ? ` + Full method ${formatBytes(proj.method)}` : ''}` +
        `${proj.tiles ? ` + tiled planes ${formatBytes(proj.tiles)}` : ''}` +
        `${proj.wasm ? ` + planes being copied ${formatBytes(proj.wasm)}` : ''}) ` +
        (wasmPlanes
          ? `vs the ${formatBytes(ramBudget)} memory limit, ${formatBytes(proj.pool)} of it in buffers vs ${formatBytes(budget)}`
          : `vs budget ${formatBytes(budget)}`),
      over ? 'error' : 'info',
      'Dense',
    ])
    if (over) {
      emit('log', [
        'Aborting before start — projected memory exceeds the budget. ' +
          'Choose a lower Quality (e.g. Medium) or raise the memory budget (Settings ▸ Compute), then run again.',
        'error',
        'Dense',
      ])
      const [need, available] = proj.total > ramBudget ? [proj.total, ramBudget] : [proj.pool, budget]
      throw userError(memoryRefusal('depth', need, available, 'depth'))
    }
    // The flat xyz of the points a photo sees; the whole cloud when it sees fewer than
    // OWN_SEED_MIN (a range from a handful of points is no range).
    const OWN_SEED_MIN = 20
    const ownSparsePositions = (pos, idx) => {
      if (!idx || idx.length < OWN_SEED_MIN) return pos
      const out = new Float64Array(3 * idx.length)
      for (let j = 0; j < idx.length; j++) {
        const i = 3 * idx[j]
        out[3 * j] = pos[i]
        out[3 * j + 1] = pos[i + 1]
        out[3 * j + 2] = pos[i + 2]
      }
      return out
    }
    // What the run adds to the plan above, out of what its budget leaves, never at the cost
    // of the working size (core/dense/memBudget.js depthRunExtras): helpers and a second
    // map in flight for a GPU run of whole maps in plain buffers (tiled and wasm planes
    // live in this worker's memory, and the CPU path fills every core), the photos of a
    // first pass that a geometric pass follows, and the planes kept on the GPU.
    const onGpu = !!bk.backend && !tilePx && !wasmPlanes
    const keepFor = !!settings.geomPass && !input.geomFrom && streamMaps
    const largest = Math.max(1, ...workPixels)
    const masked = images.map(depthRasterMasked)
    const used = [...new Set(rasterUses.flat())]
    // The halvings and kernel masks beside the rasters held at once, which the plan's
    // raster figure leaves out; and, in the geometric pass, the photos kept for it.
    const derived = workPixels.map((px, i) => keptPhotoBytes(px, masked[i]) - px * (masked[i] ? 2 : 1))
    const derivedBytes = peakLiveRasterBytes(derived, rasterUses)
    // What a second finished map waiting holds longer, of rasters and of what is beside them.
    const rasters = depthRasterBytes(
      workPixels,
      images.map((im) => !!im.grey),
      masked,
    )
    const heldLonger = [rasters, derived].reduce(
      (a, bytes) => a + peakLiveRasterBytes(bytes, rasterUses, 2) - peakLiveRasterBytes(bytes, rasterUses),
      0,
    )
    const heldBytes = input.geomFrom ? keptRasters.bytes : 0
    const keptWanted = keepFor ? used.reduce((a, i) => a + keptPhotoBytes(workPixels[i], masked[i]), 0) : 0
    // Each photo, its mask and, for the geometric pass, its first-pass depth.
    const gpuWanted = used.reduce(
      (a, i) => a + keptPhotoBytes(workPixels[i], masked[i]) + (settings.geomPass ? 4 * workPixels[i] : 0),
      0,
    )
    const cores = globalThis.navigator?.hardwareConcurrency ?? 2
    const extras = depthRunExtras({
      spare: Math.min(ramBudget - proj.total, budget - proj.pool) - derivedBytes - heldBytes,
      maxHelpers: onGpu ? Math.max(0, Math.min(DENSE_TUNING.depthHelperWorkers, cores - 2)) : 0,
      helperBytes: depthHelperBytes(Math.max(0, ...images.map((im) => im.width * im.height || 0)), largest),
      // The kernel buffers of one call, as the plan charges them once.
      secondCallBytes: proj.gpu + 4 * largest * ((settings.planarPrior ? 8 : 0) + (settings.geomPass ? maxSources : 0)),
      // A map's planes, the copy a helper finishes and the finished one.
      mapBytes: 60 * largest,
      lagBytes: 60 * largest + heldLonger,
      keptWanted,
      // The geometric pass of a GPU run reads a map's first-pass planes (depth, cost,
      // colours and its normals decoded, 23 B/px) and its sources' depths before its turn.
      maxAhead: input.geomFrom && onGpu ? 2 : 0,
      aheadBytes: (23 + 4 * maxSources) * largest,
      gpuWanted: onGpu ? Math.min(DENSE_TUNING.depthGpuCacheBytes, gpuWanted) : 0,
    })
    // The second map and the kept planes take only the GPU memory the calls leave; neither
    // changes a result.
    const gpuPlan = () => {
      const limit = vram.vramBytes ?? Infinity
      const calls = extras.overlap && 2 * vram.bytes <= limit ? 2 : 1
      const kept = Math.max(0, Math.min(extras.gpuBytes, limit - calls * vram.bytes))
      return { calls, kept, bytes: bk.backend ? calls * vram.bytes + kept : 0 }
    }
    const planned = gpuPlan()
    extras.overlap &&= planned.calls === 2
    extras.gpuBytes = planned.kept
    if (bk.backend)
      emit('log', [
        `Depth maps: planned GPU memory ${formatBytes(planned.bytes)} (${formatBytes(vram.bytes)} a call, ` +
          `largest buffer ${formatBytes(vram.bufferBytes)})`,
        'info',
        'Dense',
      ])
    emit('log', [
      `Depth maps: beside the plan, ${pluralize(extras.helpers, 'helper')}, ` +
        `${extras.overlap ? 'two maps' : 'one map'} in flight, ` +
        (keepFor ? `${formatBytes(extras.keptBytes)} of ${formatBytes(keptWanted)} of photos kept, ` : '') +
        (input.geomFrom ? `${pluralize(extras.ahead, 'map')} read ahead, ` : '') +
        `${formatBytes(extras.gpuBytes)} of planes on the GPU`,
      extras.keptBytes < keptWanted ? 'info' : 'debug',
      'Dense',
    ])
    // One worker's run: a split one is reserved whole where it is split (depthRun.js).
    emit('reserve', [
      { step: 'depth', bytes: proj.total + derivedBytes + heldBytes + extras.bytes, vramBytes: planned.bytes },
    ])
    const helpers = await createDepthHelpers({
      rasterize,
      count: extras.helpers,
      onFailure: (what) => emit('log', [`Depth maps: ${what}`, 'warn', 'Dense']),
    })
    cleanups.push(helpers.close)
    if (input.geomFrom) cleanups.push(keptRasters.clear)
    else keptRasters.start(extras.keptBytes)
    keepSourcePlanes(extras.gpuBytes)
    cleanups.push(() => keepSourcePlanes(0))
    // A GPU call made again (depthMapGpu.js): one map at a time for the rest of this pass.
    let callsAlone = false
    // A lost device (ops/depthVram.js): a new plan, and one map at a time from here on.
    const lost = (err) => {
      if (!vram.lost(err)) return false
      callsAlone = true
      tilePx = vram.tilePx
      keepSourcePlanes(gpuPlan().kept)
      return true
    }
    watchRetries((err) => {
      if (err?.deviceLost) lost(err)
      if (!callsAlone)
        emit('log', [
          `Depth maps: a GPU call failed and was made again (${err?.message ?? err}) — ` +
            'one map at a time for the rest of this pass',
          'warn',
          'Dense',
        ])
      callsAlone = true
    })
    cleanups.push(() => watchRetries(null))
    if (helpers.count)
      emit('log', [
        `Depth maps: photos prepared, priors built and maps finished on ${helpers.count} helper workers`,
        'info',
        'Dense',
      ])
    const { ready, prefetch, releaseAfter, imageByUuid, ledger, prepMs } = createRasterCache({
      rasterize,
      images,
      order,
      srcUuidsByImg,
      maxDim,
      load: async (job) => {
        const kept = input.geomFrom ? keptRasters.get(job) : null
        if (kept) return kept
        const made = await helpers.prepare(job)
        if (keepFor) keptRasters.keep(job, made)
        return made
      },
    })

    const maps = []
    const transfer = []
    let streamed = 0
    // Stage A is a per-image loop FOLLOWED by the cross-view filter, which needs every
    // map before it can start. The loop therefore owns only the first slice of the bar
    // — reporting it as the whole thing left the filter (minutes on a big set) running
    // behind a bar already sitting at 100%. done/total stay honest for the readout.
    // The slice is re-derived after every image from the measured loop time vs the
    // filter's modelled cost (geomFilterLoopShare): a fixed 85/15 was ~right for neither
    // backend. A small backwards step in the fraction is absorbed by usePipeline's
    // monotonic clamp (the bar holds briefly rather than jumping back).
    let loopShare = geomConsistency ? 0.85 : 1 // until the first image measures the loop
    let pxDone = 0
    const tLoop = performance.now()
    const updateLoopShare = (done) => {
      if (!geomConsistency) return
      const s = geomFilterLoopShare({ loopMs: performance.now() - tLoop, done, total: order.length, pxDone })
      if (s != null) loopShare = s
    }
    const total = order.length
    const loopFraction = (v) => (total > 0 ? loopShare * (v / total) : 0)
    if (!(await warmUpDepthBackend({ backend: bk.backend, cpuThreads, total, emit }))) {
      bk.backend = undefined
      bk.gpuFallbacks++
    }
    // The geometric-consistency pass (ACMP's last stage): given `input.geomFrom`, the run's
    // first-pass maps as saved file entries, this call runs each image again against its
    // neighbours' first-pass depths (core/dense/depthMap.js geomDepthMapForImage) and emits
    // the new maps. The store saves them staged and promotes them once every map is done
    // (utils/opfs/depth.js), so no first-pass plane changes while the pass still reads it.
    const geomFrom = input.geomFrom ? new Map(input.geomFrom.map((e) => [e.uuid, e])) : null
    if (geomFrom)
      emit('log', [`Depth maps: geometric-consistency pass over ${pluralize(order.length, 'map')}`, 'info', 'Dense'])
    // Neighbours' first-pass depth planes, read on demand; neighbouring captures share most
    // sources, so the most recent DENSE_TUNING.geomDepthCache are kept.
    const srcDepthCache = new Map()
    const firstPassDepth = (uuid) => {
      const entry = geomFrom.get(uuid)
      if (!entry) return null
      // The promise is kept, so that two maps that ask at once read a plane once.
      let d = srcDepthCache.get(uuid)
      if (d) {
        srcDepthCache.delete(uuid)
      } else {
        d = readDepthOnly(entry).then((m) => m.depth)
        while (srcDepthCache.size >= DENSE_TUNING.geomDepthCache)
          srcDepthCache.delete(srcDepthCache.keys().next().value)
      }
      srcDepthCache.set(uuid, d)
      return d
    }
    // What the geometric pass reads of map `i`: its first-pass planes and its sources'
    // depths. The next maps' are read while this one matches.
    const readGeomInputs = async (i) => {
      const entry = geomFrom.get(images[i].uuid)
      const [ph, srcDepth] = await Promise.all([
        entry ? readDepthFiles(entry) : null,
        Promise.all(srcUuidsByImg.get(i).map(firstPassDepth)),
      ])
      // The kernel takes Float32 normals, about 30 ms of decoding a megapixel map.
      if (ph?.normals && helpers.count) ph.normals = await helpers.normals(ph.normals)
      return { ph, srcDepth }
    }
    const geomAhead = new Map() // image index → the promise of its inputs
    const geomInputsOf = (i) => {
      let p = geomAhead.get(i)
      if (!p) {
        p = readGeomInputs(i)
        p.catch(() => {}) // awaited by its map
        geomAhead.set(i, p)
      }
      return p
    }
    {
      // A slow GPU (an integrated one): its second map (the first pays the shader's
      // compilation and the band sizing) took over DENSE_TUNING.gpuProbeMs, so the next is
      // computed on the CPU to compare, per pixel and source view, and the run goes on with
      // the faster; the verdict holds for this device for the rest of the session. Only
      // where the CPU path has its threads (a cross-origin isolated page): on one core it
      // would rarely win, and the bands keep a slow GPU from freezing the screen anyway.
      // `bk.probe`: { gpuMsPerUnit, gpu } while the CPU map is under way.
      const canProbe =
        cpuThreads > 1 && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined'
      // A finished map's filtering, statistics, preview and hand-over run while the next
      // map matches: in a helper, or without one on this thread, pausing between their
      // loops so the next map's GPU bands keep being submitted. The hand-overs are chained,
      // so maps leave in order. At most one map waits for it: map k+1 starts once map
      // k−1's is done. With helpers, two may, where the memory budget leaves room for one
      // more map (finishing a map takes longer than matching it in the geometric pass).
      // The next map starts matching once the GPU has no more to do for this one than is
      // already queued: while a helper builds its planar prior, or (geometric pass) while
      // it reads back. Two maps at once at most, their GPU work one call at a time
      // (depthMapGpu.js), and only where the budget holds both (`extras.overlap`). Not
      // before the GPU is settled on (its check and the slow-GPU probe, on the first maps)
      // and not after a GPU error or a call made again.
      const mayOverlap = () =>
        extras.overlap &&
        helpers.count > 0 &&
        bk.backend &&
        !bk.probe &&
        bk.gpuMaps >= 2 &&
        !bk.gpuFallbacks &&
        !callsAlone
      const matching = [] // the maps matching, the older first
      let matchedAt = 0
      let postChain = Promise.resolve(),
        postError = null
      const pause = () => new Promise((resolve) => setTimeout(resolve, 0))
      const handingOver = [] // the maps not yet known to be handed over, in order
      for (let k = 0; k < total; k++) {
        while (handingOver.length > extras.lag) await handingOver.shift()
        while (matching.length > 1) await matching.shift().catch(() => {}) // its chain reports it
        if (postError) throw postError
        const i = order[k]
        const img = images[i]
        if (k > 0) updateLoopShare(k)
        emit('progress', [k, total, img.name, loopFraction(k)])

        const srcUuids = srcUuidsByImg.get(i)
        if (srcUuids.length === 0) {
          emit('log', [`Depth maps: ${img.name} skipped (no overlapping views)`, 'warn', 'Dense'])
          releaseAfter(i)
          continue
        }
        const imgBestK = autoBestKMode ? autoBestK(srcUuids.length) : bestK

        let gpuFree = () => {}
        const { r: rRef, gray: refGray, mask: refMask } = await ready(img)
        const ref = {
          gray: refGray,
          width: rRef.width,
          height: rRef.height,
          K: scaleK(paddedK(img.K, rRef), gridScale(rRef)),
          cam: { R: img.R, t: img.t },
        }
        const sources = []
        for (const u of srcUuids) {
          const s = imageByUuid.get(u)
          const { r: rs, gray: srcGray, mask: srcMask } = await ready(s)
          // Source masks (film frame / fiducials) must be excluded from the ZNCC match,
          // not just from the reference's own depth: otherwise a reference pixel finds a
          // spurious low-cost match against a neighbour's high-contrast border, leaking
          // those edges into the depth map. Build the LUT at the source's working size.
          // The mask is drawn in scan space; move it the same way the raster moved —
          // the film scan→canonical warp, or the plain distortion map.
          // A widened fisheye canvas also excludes its pixels off the photo.
          sources.push({
            gray: srcGray,
            w: rs.width,
            h: rs.height,
            K: scaleK(paddedK(s.K, rs), gridScale(rs)),
            cam: { R: s.R, t: s.t },
            mask: srcMask,
          })
        }

        // The next map's images decode and warp while this one matches, and the geometric
        // pass reads the planes of as many maps ahead as the plan has room for.
        prefetch(k + 1)
        if (geomFrom)
          for (const j of order.slice(k, k + 1 + extras.ahead)) if (srcUuidsByImg.get(j).length) geomInputsOf(j)
        // Always stream depthMapForImage's own log (coarse-to-fine plan, debug level).
        const logHooks = {
          onLog: (m, l, c) => emit('log', [`${img.name}: ${m}`, l, c]),
          // Fractional within-image progress (0..1 across pyramid levels), folded into
          // the per-image emit so the bar glides through a minute-long WASM image.
          onProgress: (f) => emit('progress', [k + f, total, img.name, loopFraction(k + f)]),
          // In a helper (without one, depthMap.js builds it here); the next map may start.
          ...(helpers.count
            ? {
                buildPrior: (dm, K, opts) => {
                  gpuFree()
                  return helpers.prior(dm, K, opts)
                },
              }
            : {}),
        }
        // The run's per-image settings: GPU or CPU decide the view selection and threads.
        const settingsFor = (backend) => ({
          window,
          iterations,
          bestK: imgBestK,
          coarseLong,
          region: settings.region ?? null,
          bilateralSigmaColor: settings.bilateralSigmaColor,
          bilateralSigmaSpatial: settings.bilateralSigmaSpatial,
          viewSelection: resolveViewSelection(settings.viewSelection, !!backend),
          windowStep: settings.windowStep,
          threads: backend ? 0 : cpuThreads,
          planarPrior: settings.planarPrior,
          priorMaxCost: settings.priorMaxCost,
          priorIterations: settings.priorIterations,
          tilePx,
          wasmPlanes,
          maxBindingBytes: backend ? vram.maxBindingBytes : 0,
          onQueued: () => gpuFree(),
        })
        // The reference's colours where its photo was kept without them.
        let firstRgb = null
        const match = () =>
          depthMapOnBackend(bk, {
            k,
            total,
            img,
            ref,
            sources,
            // The points this photo sees (its own tracks), not every point in front of
            // it: an occluded point behind a wall widens the depth range and loosens the
            // prior. A photo with too few falls back to the whole cloud.
            sparsePos: ownSparsePositions(sparse.pos, sparseIndex.get(img.uuid)),
            srcUuids,
            settingsFor,
            logHooks,
            lost,
            geomInputs: geomFrom
              ? async () => {
                  const inputs = await geomInputsOf(i)
                  geomAhead.delete(i)
                  firstRgb = inputs.ph?.rgb ?? null
                  return inputs
                }
              : null,
            canProbe,
            settings,
            emit,
          })
        // → () => the finished map (helpers.finish), with its matching time; null: no map.
        const matchMap = async () => {
          const { dm, imgMs: took } = await match()
          // A map that ran beside the one before it is charged only the time after that one.
          const now = performance.now()
          const imgMs = Math.min(took, now - matchedAt)
          matchedAt = now
          if (!dm) {
            emit('log', [`Depth maps: ${img.name} skipped (no sparse depth support)`, 'warn', 'Dense'])
            return null
          }
          const finished = helpers.finish(
            {
              dm,
              of: {
                img: { uuid: img.uuid, name: img.name, R: img.R, t: img.t },
                rRef: rRef.data || rRef.channel ? rRef : { ...rRef, rgb: firstRgb },
                refMask,
                ref: { K: ref.K },
                srcUuids,
                imgBestK,
                imgMs,
              },
              // A streamed map is only saved: it is serialized where it is finished.
              // Shared planes are written from where they are, by the page.
              opts: { speckleFilter, filterRadius, filterRelTol, wasmPlanes, store: streamMaps && !wasmPlanes },
            },
            pause,
          )
          return { finished, imgMs }
        }
        const handOver = async ({ finished, imgMs }) => {
          const { map, planes, cs, logs, ms } = await finished()
          for (const [ev, args] of logs) emit(ev, args)
          const px = map.width * map.height
          perImage.push({
            ms: imgMs,
            coveragePct: (100 * cs.valid) / px,
            costMedian: cs.median,
          })
          pxDone += px
          prepMs.post += ms
          if (streamMaps) {
            emit('map', [map], planes)
            streamed++
            const tWait = performance.now()
            if (input.settings?.ackToken) await untilSaved(input.settings.ackToken, streamed, unsavedLimit)
            prepMs.saveWait += performance.now() - tWait
          } else {
            maps.push(map)
            transfer.push(...planes)
          }
        }
        const gate = new Promise((resolve) => (gpuFree = resolve))
        const matched = matchMap()
        matched.catch(() => {}) // awaited in turn, after the maps before it
        matching.push(matched)
        postChain = postChain
          .then(async () => {
            const m = await matched
            if (m) await handOver(m)
            releaseAfter(i) // evict rasters this image was the last consumer of
          })
          .catch((err) => {
            postError ??= err
          })
        handingOver.push(postChain)
        await (mayOverlap() ? Promise.race([gate, matched]) : matched)
      }
      await postChain
      if (postError) throw postError
    }
    // Back in image order, as the maps were made before the run order: the filter and
    // fusion (which keeps the first point per cell) see them as before.
    if (maps.length > 1) {
      const at = new Map(imageOrder.map((i, k) => [images[i].uuid, k]))
      maps.sort((a, b) => at.get(a.uuid) - at.get(b.uuid))
    }

    emit('log', [
      `Depth maps: ${streamMaps ? streamed : maps.length}/${total} computed in ${((performance.now() - t0) / 1000).toFixed(1)}s; ` +
        `raster cache peak ${formatBytes(ledger.peak())}`,
      'info',
      'Dense',
    ])
    if (input.settings?.ackToken) acks.delete(input.settings.ackToken)
    const sec = (ms) => `${(ms / 1000).toFixed(1)} s`
    emit('log', [
      `Depth maps: time — matching ${sec(perImage.reduce((a, p) => a + p.ms, 0))}, ` +
        `${prepMs.decoded} rasters decoded + warped ${sec(prepMs.raster)}, masks ${sec(prepMs.mask)}, grey planes ${sec(prepMs.gray)} ` +
        `(of the preparation, ${sec(prepMs.waited)} not hidden behind matching), ` +
        `filtering + previews ${sec(prepMs.post)}` +
        (prepMs.saveWait > 1000 ? `, waiting for saves ${sec(prepMs.saveWait)}` : ''),
      'info',
      'Dense',
    ])

    // Cross-view geometric consistency — the only filter that sees sky/vegetation for
    // what it is (both have high NCC; only their cross-view *disagreement* gives them
    // away). Runs here, after the loop, because it needs every map's depth at once; it
    // zeroes rejected pixels in `maps`, so what we persist and hand to the ortho is the
    // filtered plane. The display PNGs above were rendered pre-filter and are only a
    // preview, so they intentionally still show the raw plane.
    let geomFilterMs = null
    if (geomConsistency && maps.length && !streamMaps) {
      updateLoopShare(total)
      const LOOP_SHARE = loopShare
      const loopMs = performance.now() - tLoop
      emit('progress', [0, maps.length, msg('progress.label.filteringDepth'), LOOP_SHARE])
      const tFilt = performance.now()
      filterDepthMapsGeometric(
        maps,
        { maxGeomCost, minConsistent, minNcc, minGeomAngleDeg },
        (m, l, c) => emit('log', [m, l, c]),
        {
          onProgress: (d, t, lbl) =>
            emit('progress', [
              d,
              t,
              msg('progress.label.crossView', { detail: lbl }),
              LOOP_SHARE + (1 - LOOP_SHARE) * (t > 0 ? d / t : 0),
            ]),
        },
      )
      const marginal = maps.filter((m) => (m.filterStats?.considered ?? 0) > 0 && m.filterStats.keptPct < 1)
      if (marginal.length) {
        const names = marginal
          .slice(0, 12)
          .map((m) => `${m.name || m.uuid} ${m.filterStats.keptPct.toFixed(1)}%`)
          .join('; ')
        emit('log', [
          `Depth filter: ${pluralize(marginal.length, 'marginal map')} kept <1% after cross-view filtering — ` +
            `${names}${marginal.length > 12 ? `; +${marginal.length - 12} more` : ''}. ` +
            'They stay saved (the orthophoto can use them) but add little to the dense cloud.',
          'warn',
          'Dense',
        ])
      }
      geomFilterMs = performance.now() - tFilt
      // Measured vs modelled, so DENSE_TUNING.geomFilterUsPerPx can be retuned from runs.
      const usPerPx = pxDone > 0 ? (geomFilterMs * 1000) / pxDone : 0
      emit('log', [
        `Depth filter: cross-view consistency in ${(geomFilterMs / 1000).toFixed(1)}s ` +
          `(${usPerPx.toFixed(2)} µs/px; ${((100 * geomFilterMs) / (geomFilterMs + loopMs)).toFixed(0)}% of the depth-map run, ` +
          `progress bar gave it ${(100 * (1 - LOOP_SHARE)).toFixed(0)}%)`,
        'info',
        'Dense',
      ])
    }

    // Streaming: the caller's filter pass owns the rest of the bar, from `loopShare`.
    if (!streamMaps) emit('progress', [total, total, msg('progress.label.depthDone'), 1])
    // Stage A summary — settings + throughput + the cross-view filter's cost and bite.
    // Persisted by the store (reconstruction.json) so a dense baseline survives a reload.
    const med = (vals) => {
      if (!vals.length) return null
      const s = [...vals].sort((a, b) => a - b)
      return s[Math.min(s.length - 1, Math.round(0.5 * (s.length - 1)))]
    }
    const filterKept = maps.map((m) => m.filterStats?.keptPct).filter((v) => v != null)
    const summary = {
      date: new Date().toISOString(),
      nMaps: streamMaps ? streamed : maps.length,
      nImages: total,
      backend: startedOnGpu ? (bk.gpuFallbacks ? 'gpu→wasm' : 'gpu') : 'wasm',
      gpuRequested: !!settings.useGpu,
      gpuFallbacks: bk.gpuFallbacks,
      settings: {
        quality: settings.quality ?? null,
        maxDim,
        maxSources,
        window,
        iterations,
        bestK: autoBestKMode ? 'auto' : bestK,
        viewSelection: resolveViewSelection(settings.viewSelection, startedOnGpu),
        planarPrior: !!settings.planarPrior,
        geomPass: !!settings.geomPass,
        speckleFilter: !!speckleFilter,
        geomConsistency: !!geomConsistency,
        maxGeomCost: geomConsistency ? maxGeomCost : null,
        minConsistent: geomConsistency ? minConsistent : null,
        minNcc: geomConsistency ? minNcc : null,
        minGeomAngleDeg: geomConsistency ? minGeomAngleDeg : null,
      },
      medianMsPerImage: med(perImage.map((p) => p.ms)),
      totalMs: performance.now() - t0,
      medianCoveragePct: med(perImage.map((p) => p.coveragePct)),
      medianCostMedian: med(perImage.map((p) => p.costMedian)),
      geomFilterMs,
      // Post-filter survival: the DF item needs both the cost of the pass and how
      // much it actually removed, per map rather than as one blended figure.
      geomFilterMedianKeptPct: med(filterKept),
      geomFilterMinKeptPct: filterKept.length ? Math.min(...filterKept) : null,
      geomFilterMarginalMaps: filterKept.filter((v) => v < 1).length,
      projectedPeakBytes: proj.total,
      budgetBytes: budget,
      streamed: !!streamMaps,
    }
    // Streaming: the bar share the cross-view filter pass should take over from.
    if (geomConsistency && streamMaps) updateLoopShare(total)
    const gpuTimes = await takeGpuTimes() // a measurement run's pass times, else null
    const loop = streamMaps && geomConsistency ? loopShare : 1
    return { result: { maps, summary, perImage, loopShare: loop, ...(gpuTimes && { gpuTimes }) }, transfer }
  }

  // The cross-view consistency filter over SAVED depth maps: file handles in, read on
  // demand (reference: depth + cost; candidates: depth, through a byte-bounded LRU).
  // Judges every map against the unfiltered planes first, then emits each filtered
  // depth plane as a 'filtered' event for the caller to write back. Same verdicts as
  // the in-memory pass (core/dense/mvs.js filterDepthMapsGeometricStreamed).
  //   input: { maps: [entry with files], settings, from } — `from` is where Stage A's
  //   loop left the progress bar.
  // `refs` (a subset of map indices) and `workers` (how many such calls run at once)
  // split one filter over the pool: each call judges its own maps with a 1/workers share
  // of the cache budget and returns their masks, WITHOUT writing anything — the other
  // calls are still reading these maps' unfiltered planes as candidates (and a File read
  // after its file was rewritten fails as NotReadable). Once every call has judged, the
  // caller sends the masks back (`apply`: { refs, masks }) to be applied and emitted.
  async function filterDepthMaps([input], { emit }) {
    const { maps: entries, settings = {}, from = 0, refs = null, workers = 1, apply = null, byView = false } = input
    // A map's filtered depth plane, as it is stored. The filter only takes pixels out, so
    // their codes are set to "no value": the range and every other code stay.
    const filtered = async (entry, mask) => {
      const depth = await entry.files.depth.arrayBuffer()
      applyPackedMask(depthCodes(depth), mask)
      return { uuid: entry.uuid, depth, coverage: depthCoverage(decodePlane('depth', depth)) }
    }
    if (apply) {
      for (let k = 0; k < apply.refs.length; k++) {
        const map = await filtered(entries[apply.refs[k]], apply.masks[k])
        emit('filtered', [{ ...map, filterStats: apply.stats?.[k] }], [map.depth])
        emit('progress', [k + 1, apply.refs.length, msg('progress.label.writingFiltered')])
      }
      return { result: { written: apply.refs.length }, transfer: [] }
    }
    const partial = !!refs
    const opts = {
      ...filterSettings(settings),
      // A share of the run's memory budget for cached candidate planes.
      cacheBytes:
        Math.max(64 * 1024 ** 2, Math.min(2 * 1024 ** 3, (settings.memBudgetBytes || DEFAULT_BUDGET_BYTES) / 4)) /
        workers,
      ...(partial ? { refs, summaryLogs: false } : {}),
      byView,
    }
    const metas = entries.map(({ files: _files, ...meta }) => meta)
    const judgeShare = 0.9 // judging dominates; writing back is one read + one write per map
    const at = (f) => from + (1 - from) * f
    const t0 = performance.now()
    const io = {
      // Judged here and dropped: read into wasm memory, outside the tab's buffer pool
      // (depthFileReader.js `local`). The planes written back below are posted, so plain.
      loadReference: (i) => readDepthAndCost(entries[i], { local: true }),
      loadDepth: async (i) => (await readDepthOnly(entries[i], { local: true })).depth,
    }
    const own = refs ?? entries.map((_, i) => i)
    emit('progress', [0, own.length, msg('progress.label.filteringDepth'), at(0)])
    const { masks, stats, totals, loads, hits, nCand } = await filterDepthMapsGeometricStreamed(
      metas,
      io,
      opts,
      (m, l, c) => emit('log', [m, l, c]),
      {
        onProgress: (d, t, lbl) =>
          emit('progress', [
            d,
            t,
            msg('progress.label.crossView', { detail: lbl }),
            at(judgeShare * (t > 0 ? d / t : 0)),
          ]),
      },
    )
    const judgeMs = performance.now() - t0
    if (partial) {
      const own = refs.map((i) => masks[i])
      return {
        result: {
          stats,
          totals,
          loads,
          hits,
          nCand,
          judgeMs,
          ms: performance.now() - t0,
          cacheBytes: opts.cacheBytes,
          masks: own,
        },
        transfer: own.map((m) => m.buffer),
      }
    }
    for (let k = 0; k < own.length; k++) {
      const i = own[k]
      const map = await filtered(entries[i], masks[i])
      masks[i] = null
      emit('filtered', [{ ...map, filterStats: stats[i] }], [map.depth])
      emit('progress', [
        k + 1,
        own.length,
        'Writing filtered depth maps…',
        at(judgeShare + ((1 - judgeShare) * (k + 1)) / own.length),
      ])
    }
    const marginal = metas.map((m, i) => ({ m, s: stats[i] })).filter(({ s }) => s.considered > 0 && s.keptPct < 1)
    if (marginal.length) {
      const names = marginal
        .slice(0, 12)
        .map(({ m, s }) => `${m.name || m.uuid} ${s.keptPct.toFixed(1)}%`)
        .join('; ')
      emit('log', [
        `Depth filter: ${pluralize(marginal.length, 'marginal map')} kept <1% after cross-view filtering — ` +
          `${names}${marginal.length > 12 ? `; +${marginal.length - 12} more` : ''}. ` +
          'They stay saved (the orthophoto can use them) but add little to the dense cloud.',
        'warn',
        'Dense',
      ])
    }
    const ms = performance.now() - t0
    let px = 0
    for (const m of metas) px += m.width * m.height
    emit('log', [
      `Depth filter: cross-view consistency in ${(ms / 1000).toFixed(1)}s (streamed from saved maps; ` +
        `${((judgeMs * 1000) / Math.max(1, px)).toFixed(2)} µs/px judging)`,
      'info',
      'Dense',
    ])
    emit('progress', [entries.length, entries.length, msg('progress.label.depthDone'), 1])
    return { result: { stats, totals, ms }, transfer: [] }
  }

  // Stage B — Build Point Cloud (dense). Fuses the depth maps from Stage A into a
  // single coloured point cloud (pure compute in core/dense/mvs.js).
  // Parallel fusion over saved maps (the store drives it): `mode: 'plan'` runs the
  // pre-passes and returns the slab plan; `mode: 'slab'` fuses one slab of `plan` and
  // returns it in the cloud's layout with its counters. Without a mode, one call does
  // it all (with `settings.plan`, it skips the pre-passes).
  // A split plan's pre-passes (`splitPlan`): the plan asks for each one as a batch, which
  // goes to the page as a 'batch' event; the page runs it over the pool (`mode:
  // 'prepass'`, this worker included — its plan call is waiting meanwhile) and hands the
  // parts back through fusePlanAnswer.
  const planBatches = new Map() // token → resolve
  let planBatchSeq = 0
  function fusePlanAnswer([token, parts]) {
    planBatches.get(token)?.(parts)
    planBatches.delete(token)
    return { result: true }
  }
  async function densify([input], { emit }) {
    const { maps, streamed = false, settings = {}, mode = null, plan = null, slab = null } = input
    if (mode) {
      const log = (m, l, c) => emit('log', [m, l, c])
      // Fusion's reads stay in this worker: into wasm memory, outside the tab's buffer
      // pool (depthFileReader.js `local`).
      const local = { local: true }
      const load = (i) => readDepthFiles(maps[i], local)
      const loadDepth = (i) => readDepthOnly(maps[i], local)
      const loadLight = (i) => readDepthCostMap(maps[i], local)
      const loadCrop = (i, box) => readDepthCrop(maps[i], box, local)
      if (mode === 'prepass') {
        // One share of a pre-pass: its maps' light planes, one at a time.
        const { batch, refs } = input
        const it = fusionPrepassSteps(maps, refs, batch.batch, batch.params)
        let r = it.next()
        while (!r.done) r = it.next(await loadLight(r.value.light))
        return { result: r.value, transfer: [] }
      }
      if (mode === 'plan') {
        const runBatch = input.splitPlan
          ? (request) =>
              new Promise((resolve, reject) => {
                const token = `${++planBatchSeq}`
                planBatches.set(token, (parts) =>
                  parts?.error ? reject(new Error(`fusion plan: ${parts.error}`)) : resolve(parts),
                )
                emit('batch', [token, request])
              })
          : undefined
        const res = await fuseDepthMapsStreamed(maps, load, { ...settings, planOnly: true }, log, {
          loadDepth,
          loadLight,
          runBatch,
          onNotice: (notice) => emit('notice', [notice]),
          onReserve: (plan) => emit('reserve', [plan]),
          onPlanProgress: (d, t, lbl, f) => emit('progress', [d, t, lbl, f, 'plan']),
        })
        return {
          result: res.refused ? { plan: null, refused: res.refused } : { plan: res, refused: null },
          transfer: [],
        }
      }
      const parts = []
      const run = await fuseDepthMapsStreamed(maps, load, { ...settings, plan, slabIndices: [slab] }, log, {
        loadDepth,
        loadLight,
        loadCrop,
        onTile: (p) => parts.push(p),
        onProgress: (d, t, lbl) => emit('progress', [d, t, lbl, undefined, 'fuse']),
      })
      const part = parts[0]
      return {
        result: { part, counters: run.counters, stream: run.stream },
        transfer: [part.pos.buffer, part.col.buffer, part.nrm.buffer],
      }
    }
    const total = Math.max(1, maps.length)
    emit('progress', [0, total, msg('progress.label.fusing')])
    const tFuse = performance.now()
    // fuseDepthMaps streams kept pixels straight into the voxel merge and returns the
    // packed flat buffer [x,y,z,r,g,b] per point — no per-point object list (the OOM).
    const fuse = streamed
      ? (ms, options, log, hooks) =>
          fuseDepthMapsStreamed(ms, (i) => readDepthFiles(ms[i], { local: true }), options, log, {
            ...hooks,
            loadDepth: (i) => readDepthOnly(ms[i], { local: true }),
            loadLight: (i) => readDepthCostMap(ms[i], { local: true }),
            loadCrop: (i, box) => readDepthCrop(ms[i], box, { local: true }),
          })
      : fuseDepthMaps
    // Each finished slab (one, unless fusion tiles to fit the budget) comes in the
    // cloud's own layout, its accumulator already released; the slabs are joined at the end.
    // The plan's pre-passes take the first FUSION_PLAN_SHARE of the bar, the slabs the
    // rest (a plan handed in has already been run: its share is filled at once). Each
    // event names its phase, so the progress modal times the two apart.
    const parts = []
    const share = settings.plan ? 0 : FUSION_PLAN_SHARE
    const flat = await fuse(maps, settings, (m, l, c) => emit('log', [m, l, c]), {
      onNotice: (notice) => emit('notice', [notice]),
      onReserve: (plan) => emit('reserve', [plan]),
      onPlanProgress: (d, t, lbl, f) => emit('progress', [d, t, lbl, share * f, 'plan']),
      onProgress: (d, t, lbl) => emit('progress', [d, t, lbl, share + (1 - share) * (t > 0 ? d / t : 0), 'fuse']),
      onTile: (p) => parts.push(p),
    })
    const cloud = joinCloudParts(parts)
    const nPoints = cloud.count
    // The fusion pre-flight refused (already logged with its numbers): no cloud, but
    // the transferred planes still go home below.
    if (!flat.refused)
      emit('log', [
        `Dense cloud: fused ${maps.length} depth maps → ${nPoints} points ` +
          `in ${((performance.now() - tFuse) / 1000).toFixed(1)}s` +
          (nPoints === 0
            ? ' — no pixel passed the cross-view check; check the camera calibration and the depth-map Quality, or loosen Max matching cost, Min consistent views or Min triangulation angle'
            : ''),
        nPoints === 0 ? 'error' : 'info',
        'Dense',
      ])
    emit('progress', [total, total, msg('progress.label.done')])
    // The store transfers each map's depth/cost/rgb/normals buffers in (no clone), so
    // return them so they round-trip home and the store can re-attach them to its
    // depthMaps cache (ortho reuses them). dims/K/R/t never left the main thread.
    const mapBuffers = (streamed ? [] : maps).map((m) => ({
      uuid: m.uuid,
      depth: m.depth,
      cost: m.cost,
      rgb: m.rgb,
      normals: m.normals || null,
    }))
    const transfer = [cloud.pos.buffer, cloud.col.buffer, cloud.nrm.buffer]
    for (const m of streamed ? [] : maps) {
      transfer.push(m.depth.buffer, m.cost.buffer, m.rgb.buffer)
      if (m.normals) transfer.push(m.normals.buffer)
    }
    return { result: { cloud, summary: flat.summary ?? null, refused: flat.refused ?? null, mapBuffers }, transfer }
  }

  return { depthBackend, computeDepthMaps, depthAck, filterDepthMaps, densify, fusePlanAnswer }
}
