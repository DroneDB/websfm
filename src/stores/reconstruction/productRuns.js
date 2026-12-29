import { photoSourceOf } from '../../utils/image.js'
import { DEFAULT_BUDGET_BYTES, formatBytes } from '../../core/dense/memBudget.js'
import { disabledUuids } from '../../core/imageEnabled.js'
import {
  stageDemPoints,
  demBlockBytes,
  demHalo,
  demAggregate,
  demFillsArea,
  coreExtent,
  DEM_STAGE_BYTES_PER_POINT,
  DEM_BIN_BYTES_PER_POINT,
} from '../../core/products/dem.js'
import { MAX_FLOAT64_XYZ_POINTS } from '../../core/bufferLimit.js'
import { lodWait, readPieces } from './cloudLod.js'
import { demGridFor, orthoGridFor, orthoDemSurface } from '../../core/products/rasterSize.js'
import { surveyArea } from '../../core/products/demArea.js'
import { gridGeometry } from '../../core/products/surface.js'
import { frameFromSpec } from '../../core/products/frameSpec.js'
import { photoGsd } from '../../core/products/photoGsd.js'
import { pointView } from '../../core/products/pointView.ts'
import { isStreamed, isKeptInOctree } from '../../core/lod/streamed.js'
import { regionContains, regionCopy } from '../../core/products/region.js'
import {
  generateDem as workerGenerateDem,
  generateOrtho as workerGenerateOrtho,
  releaseIdleWorkers,
  endIdleWorkers,
  endWorkersAfter,
  orthoPlan as workerOrthoPlan,
  orthoLabels as workerOrthoLabels,
  orthoShare as workerOrthoShare,
  orthoReply as workerOrthoReply,
  orthoOpenWork as workerOrthoOpenWork,
  orthoCogAdd as workerOrthoCogAdd,
  orthoFinish as workerOrthoFinish,
  demBlocks as workerDemBlocks,
  demCogAdd as workerDemCogAdd,
  demFinish as workerDemFinish,
  POOL_SIZE,
  isAbort,
  throwIfCancelled,
  cancelRun,
} from '../../workers/computeClient.js'
import { countUses, createPhotoBroker, linkWorkers } from '../../core/products/orthoPhotos.js'
import { createNeeds, cutBytesExpected } from '../../core/products/orthoCrops.js'
import {
  describeLabelFit,
  fitOrthoLabels,
  orthoFilesBytes,
  orthoPeakBytes,
  orthoStorageShortage,
} from '../../core/products/orthoMemory.js'
import { dealGroupRuns, unionMaps } from '../../core/products/orthoPlan.js'
import { createOrthoWatch } from '../../core/products/orthoWatch.js'
import { orthoSpillFolder } from '../../utils/opfs/orthoSpill.js'
import { createBlockProgress, createStepProgress, createLogPacer } from '../../utils/blockProgress.js'
import { pluralize } from '../../core/textFormat.js'
import { unitName } from '../../core/products/rasterUnits.js'
import { bufferFailureText } from '../../core/bufferLimit.js'
import { bigArrayCaps, transferList } from '../../core/bigArray.js'
import { stampOf } from '../../core/products/productSet.js'
import { demPointClasses, demClassesLabel } from '../../core/products/cloudStyle.js'
import { DEM_DEFAULTS, ORTHO_DEFAULTS } from '../../core/defaults.user.js'
import { msg } from '../../core/i18n/msg.js'
import { demSteps, orthoSteps, progressShare } from '../../core/runSteps.js'
import { render } from '../../core/i18n/index.js'
import { rollingShutterWarps } from '../../core/sfm/rollingShutter.js'
import { exposureOf } from '../../core/products/colourGains.js'
import { withMemoryStep, stepSettings, showRefusal, pageHeld } from '../memory.js'

// Generating the computed rasters, split out of useReconstructionStore: the DEM
// from the densest cloud and the orthophoto over a DEM or mesh surface, each in
// the frame the settings ask for. The records themselves (rename, style, map
// layer, removal) are reconstruction/products.js.
//
// Deps are the store's own refs and helpers; the store keeps the state.

// The bar's share of reading a DEM's points from the cloud's octree; the grid takes the
// rest. A guess (the read can be most of a run on a large streamed cloud, or a moment on
// a small one): the progress dialog measures each step's rate afresh.
const DEM_READ_SHARE = 0.3

export function createProductRuns({
  activeRegion,
  putRasterProduct,
  dem,
  demSource,
  depthMapInput,
  effectiveFrameSpec,
  frameModelFor,
  frameStampOf,
  groundSource,
  images,
  imagesStore,
  isPersisting,
  log,
  mainSparseCloud,
  meshCloud,
  ortho,
  orthoSurfaces,
  projects,
  reconStatus,
  saveProductRecord,
  sparseCameras,
  withPreviewUrl,
  extractCloudPoints = null,
  validGeoref = null,
  clouds = null,
  // Says which photos the depth maps leave out (depthRun.js).
  warnPhotosLeftOut = null,
  // Runs a step with no octree build beside it (cloudLod.js). It may wait first, so a step
  // reads what it works on before it, and the user's clicks meanwhile change nothing.
  withLodBuildsHeld = (step) => step(),
  // The arrays of a cloud kept in its octree, for as long as a run reads them (cloudLod.js).
  holdCloudPoints = (_, run) => run(() => (cloud) => cloud),
}) {
  // A run's Cancel rejects with an AbortError (computeClient.js cancelRun): a cancel,
  // logged as one, the status back to idle — not an error.
  const cancelled = (err, what, area = 'Products') => {
    if (!isAbort(err)) return false
    log(`${what} cancelled`, 'info', area)
    reconStatus.value = 'idle'
    return true
  }
  const logLine = log
  // How a DEM run reads its source cloud. A resident cloud is copied from memory when the
  // copy fits what stageDemPoints takes (one buffer, the budget), else read from its
  // octree: a 95 M-point copy (2.3 GB) failed to allocate next to the cloud itself
  // (quarry, 2026-10-17), and the grid needs no finer level than half its cell. From the
  // octree it reads at most `maxPoints`: three quarters of
  // the budget at what a point costs staged and binned by block (a grid past one plane
  // is built a 2048² block at a time, so the rest is ample), in chunks past one buffer's
  // wall. The octree's finest level holds most of a cloud, so a read that cannot take it
  // stops a level up at a quarter or an eighth of the points: with one Float64 buffer
  // (89 M points) and half the budget, a 242 M-point cloud gave its 2 m DEM 31 M
  // points and left half its cells empty, a 212 M-point one 47 M (2026-11-29).
  // `classified`: the DEM reads chosen classes (Ground only, Classes…), so a cloud
  // without them cannot be read by them. The source follows from the cloud's size and
  // the budget alone, never from whether its octree is built yet, so the same cloud gives
  // the same DEM whenever it is run: a read of the octree waits for the build (and starts
  // it), and a cloud that fits in memory needs no build to succeed.
  // `blocks`: the grid is past one plane, so the points are also listed by block, beside
  // one block being made (demGridInBlocks).
  const DEM_POINT_BYTES = DEM_STAGE_BYTES_PER_POINT + DEM_BIN_BYTES_PER_POINT
  const DEM_ONE_BLOCK_BYTES = demBlockBytes({ blockSize: 2048, halo: demHalo() })
  function demStagePlan(src, settings, classified, blocks = false) {
    const budgetBytes = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    const stageBytes = blocks
      ? src.count * DEM_POINT_BYTES + DEM_ONE_BLOCK_BYTES
      : src.count * DEM_STAGE_BYTES_PER_POINT
    const fitsMemory = src.count <= MAX_FLOAT64_XYZ_POINTS && stageBytes <= budgetBytes
    const classesKnown =
      !!src.attributes?.classification ||
      (isKeptInOctree(src) && !!src.lod.layout?.attributes?.some((a) => a.name === 'classification'))
    const fromOctree =
      isStreamed(src) ||
      (!fitsMemory &&
        !!extractCloudPoints &&
        // Only a saved project has where to build an octree.
        isPersisting() &&
        src.kind === 'dense' &&
        (!classified || classesKnown))
    return { budgetBytes, fromOctree, maxPoints: Math.floor((budgetBytes * 3) / 4 / DEM_POINT_BYTES) }
  }

  // Whether the run's grid is past one plane, asked only where that decides how the cloud
  // is read: its points fit the budget, but not with their block lists beside them. From
  // the dialog's own estimate; where there is none yet (no georeference), yes.
  async function demGridInBlocks(src, settings, classified) {
    const plain = demStagePlan(src, settings, classified)
    if (plain.fromOctree || !demStagePlan(src, settings, classified, true).fromOctree) return false
    const size = await estimateRasterSize('dem', settings)
    return !!(size?.blocks || size?.unavailable)
  }

  // Build a DEM from the densest available cloud, in the requested frame
  // (settings.crs: 'local' | 'project'). A new DEM invalidates the old ortho.
  // settings.points 'ground' builds a DTM from the ground class (LAS 2) of a
  // classified cloud instead, and 'classes' a DEM of the chosen classes (a canopy DSM).
  // A raster run's closing line (docs/conventions.md ▸ The console): its size, cell and time.
  // A tiled raster keeps a preview overview in width/height/gsd; its full size is
  // fullWidth/fullHeight/fullGsd.
  function rasterClosing(what, record, t0) {
    const unit = record.unit === 'model' ? 'model units' : (record.unit ?? '')
    const width = record.fullWidth ?? record.width
    const height = record.fullHeight ?? record.height
    const gsd = record.fullGsd ?? record.gsd
    log(
      `${what} "${record.name}": ${width.toLocaleString('en')} × ${height.toLocaleString('en')} cells` +
        `${gsd ? ` at ${gsd.toPrecision(3)} ${unit}` : ''} in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
      'success',
      'Products',
    )
  }

  // A cloud kept in its octree alone that the run grids from memory is read once the run
  // has decided so (demStagePlan). The DEM reads positions alone (and the classes it picks
  // by). Where every point is gridded, the array read is the one gridded, and the step counts
  // it as that; where a Region or classes leave points out, the copy of those kept stands
  // beside it, so it is held on the page before the step takes its allowance, as a cloud in
  // memory is. That hold is taken only for a run that will read: asked with what the step is
  // about to get, demStagePlan's answer in the step can differ only towards the octree (a
  // smaller allowance, or the block lists beside the points), where nothing is read.
  const demWant = (classes) => ({
    colour: false,
    normals: false,
    attributes: classes ? ['classification'] : [],
    wide: true,
  })
  // A DEM's settings with the project's scene type, which its 'auto' values follow
  // (core/products/dem.js demAggregate, demFillsArea).
  const sceneSettings = (settings) => ({ ...settings, sceneType: projects.currentSceneType ?? null })

  const generateDem = (given = {}, onProgress) => {
    const settings = sceneSettings(given)
    const classes = demPointClasses(settings)
    const cloud = (classes ? groundSource.value : demSource.value)?.cloud
    const handedOn = !classes && !!cloud && !regionOf(cloud)
    const reads = handedOn || (!!cloud && !demStagePlan(cloud, stepSettings(settings), !!classes).fromOctree)
    return holdCloudPoints(
      reads ? [cloud] : [],
      (read) => withMemoryStep('dem', settings, { source: 'Products' }, (step) => runDemStage(step, onProgress, read)),
      { ...demWant(classes), heldByStep: handedOn },
    )
  }

  async function runDemStage(step, onProgress, read) {
    const settings = step.settings
    const tRun = performance.now()
    const sparse = mainSparseCloud.value
    const groundOnly = settings.points === 'ground'
    const classes = demPointClasses(settings)
    // What the points are, for the log: "ground", "high vegetation", "building + …".
    const what = classes ? demClassesLabel(classes) : ''
    const label = groundOnly ? 'DTM' : 'DEM'
    if (classes && !classes.length) {
      log('DEM: choose at least one class under Points', 'warn', 'Products')
      return
    }
    const auto = (value) => value == null || value === 'auto'
    if (!classes && (auto(settings.aggregate) || auto(settings.fillArea)))
      log(
        `DEM: Auto → ${demAggregate(settings) === 'median' ? 'the median' : 'the top surface'} of each cell, ` +
          `${demFillsArea(settings) ? 'the surveyed area filled' : 'no area fill'} ` +
          `(${settings.sceneType === 'object' ? 'object capture' : 'aerial / mapping'} project)`,
        'info',
        'Products',
      )
    // Single source of truth for "which cloud" — the same getter the modal shows.
    const picked = classes ? groundSource.value : demSource.value
    if (!picked) {
      log(
        classes
          ? `${label}: classify the points of a dense cloud first (Tools ▸ Point Cloud ▸ Classify points)`
          : 'DEM: build a point cloud first',
        'warn',
        'Products',
      )
      return
    }
    log(
      `DEM: source is the ${picked.kind} cloud` +
        `${picked.name ? ` "${picked.name}"` : ''} (${picked.count.toLocaleString('en')} points)` +
        (picked.kind === 'sparse'
          ? ' — cells are interpolated from tie points; build a dense cloud for a true surface'
          : ''),
      picked.kind === 'sparse' ? 'warn' : 'info',
      'Products',
    )
    // Resolve the target frame through THE resolver — never independently. A
    // 'project' request fits/refits the georeference on demand; otherwise a valid
    // scale-bar fit still makes the local frame metric (with no CRS).
    const resolved = await effectiveFrameSpec({ crs: settings.crs })
    if (settings.crs && settings.crs !== 'local' && resolved.source !== 'georef') {
      log(
        'DEM: no georeference available — using the local frame' +
          (resolved.unit === 'm' ? ', scaled to metres by the scale bars' : ''),
        'warn',
        'Products',
      )
    }
    const stage = demStagePlan(
      picked.cloud,
      settings,
      !!classes,
      await demGridInBlocks(picked.cloud, settings, !!classes),
    )
    const region = regionOf(picked.cloud)
    if (region && settings.extent !== 'all')
      log('DEM: the Region bounds the extent, so every point inside it is gridded', 'info', 'Products')
    // The picked cloud with its arrays, where the run grids them.
    let cloud = picked.cloud
    if (!stage.fromOctree) {
      // The array about to be read, where it is the one gridded (held before it is made).
      // The pieces of the file that it is read in take what the step has left.
      let room
      if (isKeptInOctree(cloud) && !classes && !region) {
        const bytes = picked.count * DEM_STAGE_BYTES_PER_POINT
        if (!step.reserve(bytes)) throw step.refusal(bytes, 'dem')
        room = step.ramBytes - bytes
        step.reserve(bytes + readPieces(cloud.lod, room).bytes)
      }
      cloud = (await read(room))(cloud)
    }
    const source = { ...picked, cloud }
    const src = source.cloud
    return withLodBuildsHeld(
      () =>
        buildDem({ step, settings, tRun, sparse, source, classes, what, label, resolved, stage, region }, onProgress),
      { reads: stage.fromOctree ? src.id : null },
    )
  }

  // The model's cameras as a product run reads them: pose, intrinsics, image size and
  // whether the photo surveys the site. A disabled one does not, but still gives the
  // local frame its up: disabling a photo must not turn the model.
  function productCameras(sparse) {
    const off = disabledUuids(images.value)
    const sizes = new Map(images.value.map((im) => [im.uuid, im.meta]))
    return [...(sparse?.cameras ?? new Map()).entries()].map(([uuid, cam]) => ({
      uuid,
      R: cam.R.map((r) => [...r]),
      t: [...cam.t],
      K: { ...cam.K },
      width: sizes.get(uuid)?.width ?? null,
      height: sizes.get(uuid)?.height ?? null,
      surveys: !off.has(uuid),
    }))
  }

  // The Region that cuts a source's points: none for an imported cloud, in its own frame.
  const regionOf = (src) => (src.imported ? null : activeRegion())

  // generateDem's run, on the inputs it read when it was started.
  async function buildDem(
    { step, settings, tRun, sparse, source, classes, what, label, resolved, stage, region: r },
    onProgress,
  ) {
    const src = source.cloud
    const groundOnly = settings.points === 'ground'
    const classSet = classes ? new Set(classes) : null
    const frameSpec = resolved.frameSpec
    reconStatus.value = 'running'
    try {
      // Plain copy: cloud state is reactive (Vue proxies can't be cloned), and the
      // worker takes it by transfer. Only in-region points are copied, and the copy
      // is checked against the machine's memory budget (Settings ▸ Compute).
      const { budgetBytes, fromOctree, maxPoints } = stage
      // A DEM in blocks may build them on several workers (runDem): the points are then
      // staged in shared memory, which every worker reads without a copy.
      const shared = POOL_SIZE > 2 && bigArrayCaps().shared
      const streamed = isStreamed(src)
      const cls = classes && !fromOctree ? src.attributes.classification : null
      const inRegion = r ? (x, y, z) => regionContains(r, x, y, z) : null
      const inside = cls ? (x, y, z, i) => classSet.has(cls[i]) && (!inRegion || inRegion(x, y, z)) : inRegion
      // The bar: reading the octree (when the points come from it), then the grid, each
      // with its share; the steps list them.
      const readShare = fromOctree ? DEM_READ_SHARE : 0
      const steps = demSteps({ read: fromOctree })
      if (steps.length) onProgress?.(0, 1, msg('progress.label.readingOctree'), 0, 'read', steps)
      const gridProgress = progressShare(onProgress, readShare, 1 - readShare, 'grid')
      let staged
      // Positions read for this run are handed to the grid as they are: already held.
      const own = !!src.readCopy && !inside
      if (!own) step.reserve(Math.min(src.count, fromOctree ? maxPoints : Infinity) * DEM_STAGE_BYTES_PER_POINT)
      if (fromOctree) {
        // From the octree (core/lod): down to half the cell size when one is set (finer
        // levels add nothing to a median), within maxPoints (demStagePlan), the ground
        // class for a DTM, the region as the read box. The cell size
        // is in the output frame's units and the octree in the model's: a georeferenced
        // 10 m DEM of a TMA block (scale 3,339 m a unit) read 8,270 of 60 M points.
        const unitsPerModel = frameSpec?.scale > 0 ? frameSpec.scale : 1
        // The top surface is a share of a cell's points: it reads every level the budget
        // holds, and then gives what the points in memory give, bit for bit.
        const minSpacing =
          settings.gsd > 0 && demAggregate(settings) !== 'surface' ? settings.gsd / 2 / unitsPerModel : 0
        const { cloud: flat, plan } = await extractCloudPoints(
          src,
          {
            classes,
            fields: 'xyz',
            chunked: true,
            shared,
            maxPoints,
            minSpacing,
            ...(r ? { box: regionCopy(r) } : {}),
          },
          (d, t, lbl, f) => {
            const label = lodWait.value ? msg('progress.label.buildingOctree') : msg('progress.label.readingOctree')
            progressShare(onProgress, 0, readShare, 'read')(d, t, label, f)
          },
        )
        staged = { pos: flat.pos, count: flat.count, total: src.count }
        const unit = unitName(resolved.unit) ?? 'model units'
        const spacing = (v) => `${(v * unitsPerModel).toPrecision(3)} ${unit}`
        log(
          `${label}: read ${flat.count.toLocaleString('en')} ${what ? `${what} ` : ''}points ` +
            `of ${streamed ? 'the streamed cloud' : `the cloud's octree (${src.count.toLocaleString('en')} points)`} ` +
            (plan.complete ? '(every level of its octree)' : `down to ${spacing(plan.spacing)} spacing`),
          'info',
          'Products',
        )
        // The budget stopped the read above the spacing the cell needs: many cells get
        // no point of their own (a 2 m grid from a level at 12 m left half its cells empty).
        // An Auto cell follows the points that were read, so it comes out larger. The need
        // is every point, with the quarter of the budget kept for the grid (demStagePlan).
        if (!plan.complete && (!minSpacing || plan.spacing > minSpacing))
          step.reduced(msg('memory.change.demPoints'), Math.ceil((src.count * DEM_POINT_BYTES * 4) / 3), budgetBytes)
        if (!plan.complete && !minSpacing)
          log(
            `${label}: the memory budget holds ${flat.count.toLocaleString('en')} of the cloud's ` +
              `${src.count.toLocaleString('en')} points, so the Auto cell is larger than from all of them. Raise ` +
              'the memory budget (Settings ▸ Compute) for the finer one',
            'warn',
            'Products',
          )
        if (!plan.complete && minSpacing > 0 && plan.spacing > minSpacing)
          log(
            `${label}: the memory budget holds ${flat.count.toLocaleString('en')} of the cloud's ` +
              `${src.count.toLocaleString('en')} points, ${spacing(plan.spacing)} apart where the ` +
              `${spacing(2 * minSpacing)} cell needs ${spacing(minSpacing)}: cells between them are interpolated ` +
              'or stay empty. Raise the memory budget (Settings ▸ Compute) or build at a coarser cell size',
            'warn',
            'Products',
          )
        if (!flat.count)
          throw new Error(
            classes
              ? `the cloud has no ${what} points`
              : r
                ? 'no point of the source lies inside the region'
                : 'the cloud has no points',
          )
      } else
        staged = stageDemPoints(src.kind === 'dense' ? src : { count: src.points.length, pos: src.points.pos }, {
          budgetBytes,
          inside,
          shared,
          own,
        })
      if (cls)
        log(
          `${label}: ${staged.count.toLocaleString('en')} ${what} points of ${staged.total.toLocaleString('en')}`,
          'info',
          'Products',
        )
      else if (r && !fromOctree)
        log(
          `DEM: region keeps ${staged.count.toLocaleString('en')} of ${staged.total.toLocaleString('en')} points`,
          'info',
          'Products',
        )
      if (cls && !staged.count)
        throw new Error(r ? `no ${what} point lies inside the region` : `the cloud has no ${what} points`)
      if (r && !staged.count) throw new Error('no point of the source lies inside the region')
      const points = { pos: staged.pos, count: staged.count }
      const cameras = productCameras(sparse)
      // Fresh workers: idle ones keep their last run's garbage charged to the tab's
      // shared buffer pool (computeClient releaseIdleWorkers).
      releaseIdleWorkers()
      const grid = await runDem(
        {
          points,
          cameras,
          // An imported cloud has its own frame: no photo of this project surveys it.
          imported: !!src.imported,
          region: r ? regionCopy(r) : null,
          frame: frameSpec,
          settings: {
            ...settings,
            // Where a Region cut the points, they are the extent: Dense core would trim
            // the corners of the area that was asked for.
            ...(r && { extent: 'all' }),
            memBudgetBytes: budgetBytes,
            style: dem.value?.style ?? null,
            // The heights' datum, tagged in the GeoTIFF (geotiff.js geoKeysForEpsg).
            verticalDatum: resolved.source === 'georef' ? (resolved.verticalDatum ?? null) : null,
            // The workers that may build its blocks, besides the one that writes it.
            demShares: shared ? POOL_SIZE - 1 : 1,
          },
        },
        label,
        gridProgress,
      )
      // A new DEM is the main one; DEM ▸ Replace the main DEM puts it in that one's
      // place. Either way an ortho built on the old DEM stays, marked outdated.
      const record = putRasterProduct(
        withPreviewUrl({
          ...grid,
          kind: 'dem',
          createdAt: Date.now(),
          // The run's wall time, for the Quality Report's Runs.
          buildMs: Math.round(performance.now() - tRun),
          points: groundOnly ? 'ground' : classes ? 'classes' : 'all',
          ...(classes && !groundOnly ? { classes } : {}),
          // The cloud it was built from: Show information, and what makes it outdated.
          source: { id: src.id ?? null, name: source.name ?? null, kind: source.kind },
          ...(src.id ? { basedOn: [stampOf(src)] } : {}),
          // How heights were taken and gaps filled, for the Quality Report's methods
          // (core/help/methodsUsed.js).
          aggregate: grid.aggregate ?? null,
          // An imported cloud keeps its heights as they are (demSurface.js).
          fromPhotos: !src.imported,
          fillMethod: settings.fillMethod ?? DEM_DEFAULTS.fillMethod,
          frameStamp: frameStampOf(resolved),
          // Heights are in the georeference's vertical datum (georeferencing.js).
          ...(resolved.source === 'georef' ? { verticalDatum: resolved.verticalDatum } : {}),
        }),
        { replaceId: settings.replaceMain ? (dem.value?.id ?? null) : null },
      )
      saveProductRecord(record)
      reconStatus.value = 'done'
      rasterClosing(label, record, tRun)
    } catch (err) {
      if (cancelled(err, 'DEM')) return
      showRefusal(err)
      log(
        `DEM failed: ${bufferFailureText(err?.message ?? err, 'Lower the memory budget (Settings ▸ Compute) or build at a coarser GSD')}`,
        'error',
        'Products',
      )
      reconStatus.value = 'error'
    }
  }

  // The DEM on the pool. generateDem runs on one worker; a DEM in blocks whose points are
  // in shared memory comes back as `{ split }` (workers/ops/dem.js): that worker keeps the
  // GeoTIFF writer, the others take the blocks one at a time from a shared counter, so a
  // worker that finishes early takes the next, and each block goes back to the writer.
  async function runDem(input, label, onProgress) {
    const onLog = (m, l, c) => log(m, l, c ?? 'Products')
    const progress = (d, t, lbl, f) => onProgress?.(d, t, lbl, f)
    // Shared points are posted as they are; plain ones are the worker's (core/bigArray.js).
    const transfer = transferList(Array.isArray(input.points.pos) ? input.points.pos : [input.points.pos])
    const first = await workerGenerateDem(input, { transfer, onLog, onProgress: progress, worker: 0 })
    if (!first?.split) return first
    const { plan, geom, opts, nBlocks, workers } = first.split
    const next = new Int32Array(new SharedArrayBuffer(4))
    const blockLines = createBlockProgress(nBlocks, { prefix: `${label}: ` })
    let blocks = 0
    const adds = []
    const report = () =>
      onProgress?.(
        blocks,
        nBlocks,
        msg('progress.label.rasterGridAt', { at: blockLines.label() }),
        (0.95 * blocks) / nBlocks,
      )
    report()
    await Promise.all(
      Array.from({ length: workers }, (_, k) =>
        workerDemBlocks(input.points.pos, plan, geom, opts, next, {
          worker: k + 1,
          onBlock: (b) => {
            adds.push(workerDemCogAdd(b, { worker: 0 }))
            blocks++
            const line = blockLines.finished()
            if (line) log(line, 'info', 'Products')
            report()
          },
        }),
      ),
    )
    await Promise.all(adds)
    return workerDemFinish({ worker: 0, onLog, onProgress: progress })
  }

  // Build the surface payload for an ortho run: the height source the worker will
  // turn into a grid. `settings.surface` is one of orthoSurfaces' ids. Returns null
  // (after logging why) when the chosen surface isn't available.
  //
  // A mesh/plane surface needs a frame of its own — a DEM carries the one it was
  // built in, but there may be no DEM at all now. It's resolved exactly as
  // generateDem does, so the two products stay co-registered.
  // `quiet`: no log lines (the dialogs' size estimate builds the same payload).
  // `read`: of the cloud arrays a run holds (holdCloudPoints). Without it, as for a dialog's
  // estimate, nothing is read whole: a cloud without arrays is sampled from its octree.
  async function orthoSurfacePayload(settings, resolved, { quiet = false, read = null } = {}) {
    const log = quiet ? () => {} : logLine
    const id = settings.surface ?? 'dem'
    const opt = orthoSurfaces.value.find((s) => s.id === id)
    if (!opt) {
      log(`Orthophoto: unknown surface "${id}"`, 'warn', 'Products')
      return null
    }
    if (!opt.available) {
      log(`Orthophoto: ${render(opt.hint)}`, 'warn', 'Products')
      return null
    }

    if (id === 'dem') {
      const d = dem.value
      log('Orthophoto: surface is the DEM — cells the DEM has no height for stay transparent', 'info', 'Products')
      return {
        kind: 'dem',
        grid: {
          width: d.width,
          height: d.height,
          gsd: d.gsd,
          originX: d.originX,
          originY: d.originY,
          data: d.data,
          mask: d.mask,
          frame: d.frame,
          // A DEM past one plane (SAT-3): the worker reads the surface from its COG.
          ...(d.cog && {
            cog: d.cog,
            fullWidth: d.fullWidth,
            fullHeight: d.fullHeight,
            fullGsd: d.fullGsd,
            tileSize: d.tileSize,
          }),
        },
      }
    }

    let frameSpec = resolved.source === 'georef' ? resolved.frameSpec : null
    if (settings.crs && settings.crs !== 'local' && !frameSpec) {
      log('Orthophoto: no georeference available — using the local frame', 'warn', 'Products')
    }
    // Local frame: reuse the DEM's when it was built locally, so a mesh ortho lands
    // on the same grid origin as the DEM instead of a near-identical one of its own.
    // A bare { kind:'local' } / { kind:'scaled-local' } spec is only a REQUEST —
    // buildLocalFrame derives the up-vector from the scene, so cameras + points must
    // travel with it. A reused DEM descriptor is only valid at the SAME scale: a
    // refit since then means its metres are not these metres.
    if (!frameSpec) {
      const reusable = dem.value?.frame
      const sameKind = reusable?.kind === resolved.frameSpec.kind
      const sameScale =
        resolved.frameSpec.kind !== 'scaled-local' ||
        Math.abs((reusable?.scale ?? 0) - resolved.frameSpec.scale) < 1e-12
      frameSpec = sameKind && sameScale ? reusable : resolved.frameSpec
    }
    const surfSettings = { gsd: settings.surfaceGsd > 0 ? settings.surfaceGsd : 0, extent: settings.extent ?? 'core' }

    // Taken before the cloud is read: what the user changes meanwhile is for the next run.
    const cameras = [...sparseCameras.value.entries()].map(([uuid, cam]) => ({
      uuid,
      R: cam.R.map((r) => [...r]),
      t: [...cam.t],
      K: { ...cam.K },
    }))
    const m = id === 'mesh' ? meshCloud.value : null

    // Point sample from the densest cloud: the plane's fit input, and the local
    // frame's origin/PCA fallback. Subsampled — a plane needs spread, not every
    // point, and 25 M boxed {x,y,z} in the worker is the OOM we avoid everywhere.
    // A streamed cloud has no positions in memory (pos: null): its sample is read from the
    // octree's coarse levels instead, as is that of a kept cloud no run has read.
    const src = demSource.value
    const cloud = src?.cloud ?? null
    const total = src?.count ?? 0
    const MAX_FIT = 200_000
    const strided = (srcPos, count) => {
      const stride = Math.max(1, Math.ceil(count / MAX_FIT))
      const m = count ? Math.ceil(count / stride) : 0
      const out = new Float64Array(m * 3)
      for (let i = 0, k = 0; i < count; i += stride, k++) {
        out[k * 3] = srcPos[i * 3]
        out[k * 3 + 1] = srcPos[i * 3 + 1]
        out[k * 3 + 2] = srcPos[i * 3 + 2]
      }
      return { pos: out, n: m }
    }
    let pos = new Float64Array(0),
      n = 0
    if (cloud && (isStreamed(cloud) || (!read && !cloud.pos && cloud.lod))) {
      if (!extractCloudPoints) {
        log('Orthophoto: the point cloud is streamed from its octree and cannot be sampled here', 'warn', 'Products')
        return null
      }
      try {
        const { cloud: flat } = await extractCloudPoints(cloud, { fields: 'xyz', maxPoints: MAX_FIT })
        ;({ pos, n } = strided(flat.pos, flat.count))
      } catch (err) {
        log(`Orthophoto: reading a sample of the cloud's octree failed: ${err?.message ?? err}`, 'error', 'Products')
        return null
      }
    } else if (cloud) {
      const sample = (of) => {
        const srcPos = cloud.kind === 'dense' ? of(cloud).pos : cloud.points?.pos
        if (srcPos) ({ pos, n } = strided(srcPos, total))
      }
      sample(read ? await read() : (c) => c)
    }
    // A mesh surface with no cloud to sample: its own vertices place the frame.
    if (!n && m?.pos) {
      ;({ pos, n } = strided(m.pos, m.nVerts ?? Math.floor(m.pos.length / 3)))
    }
    if (id !== 'mesh' && n < 3) {
      log('Orthophoto: a plane surface needs a point cloud to fit — build or import one first', 'warn', 'Products')
      return null
    }
    if (id === 'mesh') {
      log(
        `Orthophoto: surface is the mesh "${m.name ?? 'mesh'}" ` + `(${m.count.toLocaleString('en')} triangles)`,
        'info',
        'Products',
      )
      return {
        kind: 'mesh',
        frame: frameSpec,
        cameras,
        framePoints: pos,
        framePointCount: n,
        pos: m.pos,
        idx: m.idx,
        settings: surfSettings,
      }
    }

    log(
      `Orthophoto: surface is a plane fitted to the ${src.kind} cloud ` +
        `(${n.toLocaleString('en')} of ${total.toLocaleString('en')} points${isStreamed(cloud) ? ', from its octree' : ''})`,
      'info',
      'Products',
    )
    // The plane's fit points double as the local frame's — one sample, one array.
    return {
      kind: 'plane',
      frame: frameSpec,
      cameras,
      framePoints: pos,
      framePointCount: n,
      pos,
      count: n,
      settings: surfSettings,
    }
  }

  // The photos' GSD in the frame of an ortho surface (core/products/photoGsd.js), for
  // Ortho ▸ Auto: kept per model and frame, so the dialog's readout and the run get the
  // same number. `surface`: orthoSurfacePayload's (a DEM's grid carries its frame).
  let photoGsdMemo = { key: null, value: null }
  function orthoPhotoGsd(surface, sparse = mainSparseCloud.value) {
    const points = sparse?.points
    const spec = surface?.kind === 'dem' ? surface.grid?.frame : surface?.frame
    if (!points?.length || !points.vstart || !spec) return null
    const key = JSON.stringify([sparse.id ?? null, points.length, spec])
    if (photoGsdMemo.key === key) return photoGsdMemo.value
    const frame =
      surface.kind === 'dem'
        ? frameFromSpec(spec)
        : frameFromSpec(
            spec,
            surface.cameras ?? [],
            pointView({ pos: surface.framePoints, count: surface.framePointCount }),
          )
    let value
    try {
      value = photoGsd(sparse.cameras, points, (p) => frame.fromSfm(p))
    } catch {
      value = null
    }
    photoGsdMemo = { key, value }
    return value
  }

  // Orthorectify a surface using the cached depth maps (occlusion via their depth
  // planes, colour from their RGB planes). Needs depth maps and a surface — which
  // is a DEM only when the user picks one (see orthoSurfaces).
  // A plane or mesh surface is placed by a sample of the cloud: a cloud kept in its octree
  // is read for it before the step takes its allowance.
  const generateOrtho = (settings = {}, onProgress) => {
    const cloud = demSource.value?.cloud
    const sampled = (settings.surface ?? 'dem') !== 'dem' && !!cloud
    return holdCloudPoints(
      sampled ? [cloud] : [],
      (read) =>
        withMemoryStep('ortho', settings, { source: 'Products' }, (step) => runOrthoStage(step, onProgress, read)),
      // The sample places the surface: positions alone.
      { colour: false, normals: false, attributes: [] },
    )
  }

  async function runOrthoStage(step, onProgress, read) {
    const settings = step.settings
    const tRun = performance.now()
    const projectId = projects.currentProjectId,
      sparse = mainSparseCloud.value
    const stillCurrent = () => projectId === projects.currentProjectId && sparse === mainSparseCloud.value
    let input
    try {
      input = await depthMapInput()
    } catch (err) {
      log(`Orthophoto failed: ${err.message}`, 'error', 'Products')
      return
    }
    const { streamed } = input
    // A disabled image's map (core/imageEnabled.js) gives no colour.
    const off = disabledUuids(images.value)
    const maps = off.size ? input.maps.filter((m) => !off.has(m.uuid)) : input.maps
    if (maps.length < input.maps.length)
      log(
        `Orthophoto: ${pluralize(input.maps.length - maps.length, 'depth map')} of disabled images left out`,
        'info',
        'Products',
      )
    if (!maps.length) {
      log('Orthophoto: compute depth maps first', 'warn', 'Products')
      return
    }
    // Only a photo with a map gives colour.
    warnPhotosLeftOut?.('Orthophoto', 'Products')
    const resolved = await effectiveFrameSpec({ crs: settings.crs })
    // The source photo per map, for full-resolution colour (the depth maps then only
    // decide visibility): the same image + frame-model join dense used to build them.
    const imgByUuid = new Map(images.value.map((im) => [im.uuid, im]))
    const frameModel = frameModelFor.value
    const surface = await orthoSurfacePayload(settings, resolved, { read })
    if (!surface) return
    return withLodBuildsHeld(() =>
      buildOrtho(
        { step, settings, tRun, sparse, stillCurrent, streamed, maps, imgByUuid, frameModel, resolved, surface },
        onProgress,
      ),
    )
  }

  // generateOrtho's run, on the inputs it read when it was started.
  async function buildOrtho(
    { step, settings, tRun, sparse, stillCurrent, streamed, maps, imgByUuid, frameModel, resolved, surface },
    onProgress,
  ) {
    reconStatus.value = 'running'
    try {
      // A masked photo colours only what it passes the depth test for.
      const masked = (m) => !!imgByUuid.get(m.uuid)?.mask
      const mapsPayload = streamed
        ? maps.map((m) => ({ ...m, masked: masked(m) }))
        : maps.map((m) => ({
            uuid: m.uuid,
            masked: masked(m),
            width: m.width,
            height: m.height,
            K: m.K,
            R: m.R,
            t: m.t,
            depth: m.depth,
            cost: m.cost,
            rgb: m.rgb,
          }))
      // A rolling-shutter photo moves onto its principal row's pose, as dense read it.
      const rsWarps = sparse ? rollingShutterWarps(sparse.cameras, sparse.points) : new Map()
      const photos = []
      for (const m of maps) {
        // Waiting for photos still being prepared can be long: a Cancel stops it here.
        throwIfCancelled()
        const im = imgByUuid.get(m.uuid),
          cam = sparse?.cameras?.get(m.uuid)
        if (!im || !cam) continue
        try {
          await imagesStore.whenComputeReady(im)
        } catch {
          continue
        } // falls back to map colour
        const { dist, selfCal, fiducial, refraction } = frameModel(im)
        photos.push({
          uuid: m.uuid,
          name: im.name,
          url: photoSourceOf(im),
          width: im.meta?.width ?? null,
          height: im.meta?.height ?? null,
          K: { fx: cam.K.fx, fy: cam.K.fy, cx: cam.K.cx, cy: cam.K.cy },
          dist,
          selfCal,
          fiducial,
          rs: rsWarps.get(m.uuid) ?? null,
          refraction: refraction ?? null,
          exposure: exposureOf(im.meta),
        })
      }
      // What the step may use beside the open project (stores/memory.js): the worker plans the
      // run within it (core/products/orthoMemory.js) and refuses, with the figures, one that
      // does not fit.
      const memBudgetBytes = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
      const pageBytes = pageHeld().pool
      log(`Orthophoto: the open project holds ${formatBytes(pageBytes)} of buffers in this tab`, 'debug', 'Products')
      releaseIdleWorkers() // as for the DEM
      const res = await runOrtho(
        {
          surface,
          maps: mapsPayload,
          streamed,
          settings: { ...settings, memBudgetBytes, photoGsd: orthoPhotoGsd(surface, sparse) },
          images: photos,
        },
        step,
        onProgress,
      )
      if (!stillCurrent()) return
      // An ortho built ON the DEM inherits the DEM's recorded frame — its cells are
      // that grid's cells, so claiming today's frame would be a claim about a raster
      // this run never re-projected.
      // What the ortho was built from: its surface (the main DEM or mesh, or the cloud a
      // plane was fitted to) and the model whose photos coloured it — what makes it
      // outdated when one of them is rebuilt.
      const surfaceId = settings.surface ?? 'dem'
      const surfaceRecord =
        surfaceId === 'dem' ? dem.value : surfaceId === 'mesh' ? meshCloud.value : (demSource.value?.cloud ?? null)
      const basedOn = [surfaceRecord, sparse].filter((r) => r?.id).map(stampOf)
      // A new ortho is the main one; Orthophoto ▸ Replace the main orthophoto puts it
      // in that one's place.
      const record = putRasterProduct(
        withPreviewUrl({
          ...res,
          kind: 'ortho',
          createdAt: Date.now(),
          buildMs: Math.round(performance.now() - tRun),
          basedOn,
          // The mosaic's method, for the Quality Report (core/help/methodsUsed.js).
          method: {
            blend: settings.blend ?? ORTHO_DEFAULTS.blend,
            seamline: settings.seamline ?? ORTHO_DEFAULTS.seamline,
            seamBlend: settings.seamBlend ?? ORTHO_DEFAULTS.seamBlend,
            colourBalance: settings.colourBalance ?? ORTHO_DEFAULTS.colourBalance,
          },
          // Symbology carries over from the main ortho, like a GIS layer style (display only).
          ...(ortho.value?.style && { style: ortho.value.style }),
          frameStamp:
            (settings.surface ?? 'dem') === 'dem'
              ? (dem.value?.frameStamp ?? frameStampOf(resolved))
              : frameStampOf(resolved),
        }),
        { replaceId: settings.replaceMain ? (ortho.value?.id ?? null) : null },
      )
      saveProductRecord(record)
      reconStatus.value = 'done'
      rasterClosing('Orthophoto', record, tRun)
    } catch (err) {
      if (!stillCurrent()) return
      if (cancelled(err, 'Orthophoto')) return
      showRefusal(err)
      log(
        `Orthophoto failed: ${bufferFailureText(
          err?.message ?? err,
          'Build at a coarser GSD, or lower the memory budget (Settings ▸ Compute) so the photo cache leaves room for the rest of the tab',
        )}`,
        'error',
        'Products',
      )
      reconStatus.value = 'error'
    }
  }

  // The ortho on the pool, with a folder for the photos its memory does not hold, removed
  // however the run ends, as is the watch that says what a run that stands still waits for.
  // Its workers end with it too, one that background work keeps busy after that: they hold the
  // photos, their depth maps and the heaps of the run, which would stand beside the next step.
  async function runOrtho(input, step, onProgress) {
    const spill = orthoSpillFolder()
    const settled = endWorkersAfter(spill.close)
    const watch = createOrthoWatch({ ask: workerOrthoOpenWork, log: (text) => log(text, 'warn', 'Products') })
    watch.start()
    try {
      return await splitOrtho({ ...input, spillFolder: spill.name }, step, watch, onProgress)
    } catch (err) {
      // The other workers may wait for a photo of the one that failed: they end with it.
      if (!isAbort(err)) cancelRun('the orthophoto failed')
      throw err
    } finally {
      watch.stop()
      settled()
      endIdleWorkers({ busyToo: true })
      spill.remove() // not awaited: nothing of the run needs it
    }
  }

  // Over saved depth maps an ortho is split: one worker surveys (gains, seams), plans the
  // run and writes the GeoTIFF; the others each take a run of the groups, first to label
  // the cells of a mosaic, then to colour them, their blocks passed on to the writer
  // (workers/ops/ortho.js orthoPlan …). The blocks are the bits one worker builds
  // (core/products/ortho.js). The plan fits the workers in the step's memory, so it may use
  // fewer than asked. Resident maps would be copied into every worker: those run whole on
  // one, as does a pool of two.
  // settings.orthoWorkers: the most workers that take groups (default: the pool less one).
  async function splitOrtho(input, step, watch, onProgress) {
    // (a log line is a sign of life as well: a group's blocks end with nothing else)
    const logOf = (worker) => (m, l, c) => {
      watch.moved(worker)
      log(m, l, c ?? 'Products')
    }
    const want = input.streamed ? Math.min(POOL_SIZE - 1, input.settings.orthoWorkers ?? Infinity) : 1
    // The steps; on one worker the worker tags its reports with them and gives each its
    // share of the bar (workers/ops/ortho.js).
    const steps = orthoSteps({ split: want >= 2, surface: input.surface?.kind === 'mesh' })
    onProgress?.(0, 1, msg('progress.label.orthorectifying'), 0, steps[0].id, steps)
    if (want < 2)
      return watch.job(
        0,
        workerGenerateOrtho(input, {
          onLog: logOf(0),
          worker: 0,
          onProgress: (d, t, lbl, f, phase) => {
            watch.moved(0)
            onProgress?.(d, t, lbl, f, phase)
          },
        }),
      )
    const PLAN = 0.1 // the bar's share of the survey and plan
    const planProgress = progressShare(onProgress, 0, PLAN, 'orthoPlan')
    const planned = await watch.job(
      0,
      workerOrthoPlan(
        { ...input, settings: { ...input.settings, orthoShares: want } },
        {
          onLog: logOf(0),
          worker: 0,
          // The worker tags the survey as orthorectifying, as on one worker: here it is the plan.
          onProgress: (d, t, lbl, f) => {
            watch.moved(0)
            planProgress(d, t, lbl, f)
          },
        },
      ),
    )
    const { width, height } = planned
    let { plan, shares } = planned
    // The workers read the plan's surface, where they can share it: not a copy each.
    const { grid, pos: _pos, idx: _idx, ...surface } = input.surface
    const shared = plan.built
      ? { ...input, surface: { ...surface, ...(grid && { grid: { frame: grid.frame } }) } }
      : input
    const mosaic = !!plan.survey
    const LABELS = mosaic ? PLAN + 0.3 : PLAN // the bar's share up to the last label
    const pacer = createLogPacer()

    // The groups of one pass over the pool. Each worker starts on its own run of groups.
    // Where the page can share memory, the groups are claimed from one table (ortho.js
    // `claims`): a worker that runs out takes the back half of the unclaimed groups of the
    // longest list, and the list's owner skips what it took. Every group is built once, by
    // whoever claims it first. `run(k, list, claims, onProgress)`: worker k on a list.
    const visitsOf = (gi) => plan.groupMaps[gi].length
    const dealGroups = async (unit, report, run) => {
      const heartbeat = createStepProgress({ prefix: 'Orthophoto: ', unit, pacer })
      const claims =
        typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated
          ? new Int32Array(new SharedArrayBuffer(4 * plan.groups))
          : null
      const lists = [...shares]
      // Visits done per call, for the heartbeat (less, per call, the visits of the groups
      // taken off its list).
      const done = [],
        totals = [],
        taken = [],
        parts = []
      const runList = async (k, list) => {
        const c = done.length // = its index in lists
        done.push(0)
        totals.push(0)
        taken.push(0)
        const progress = (d, t) => {
          watch.moved(k + 1)
          done[c] = d
          totals[c] = t
          const all = done.reduce((a, b) => a + b, 0),
            of = totals.reduce((a, b, i) => a + b - taken[i], 0)
          report(all, of)
          const line = of > 0 ? heartbeat.step(all, of) : null
          if (line) log(line, 'info', 'Products')
        }
        const part = await watch.job(k + 1, run(k, list, claims, progress))
        parts.push({ ...part, worker: k }) // a worker runs a list of its own, then any it takes
      }
      const steal = () => {
        let best = [],
          from = -1
        for (const [c, list] of lists.entries()) {
          const left = list.filter((gi) => Atomics.load(claims, gi) === 0)
          if (left.length > best.length) {
            best = left
            from = c
          }
        }
        if (!best.length) return null
        const more = best.slice(Math.floor(best.length / 2))
        const part =
          totals[from] /
          Math.max(
            1,
            lists[from].reduce((n, gi) => n + visitsOf(gi), 0),
          )
        taken[from] += part * more.reduce((n, gi) => n + visitsOf(gi), 0)
        return more
      }
      let stolen = 0
      await Promise.all(
        shares.map(async (list, k) => {
          await runList(k, list)
          for (let more = claims && steal(); more; more = steal()) {
            lists.push(more)
            stolen += more.length
            await runList(k, more)
          }
        }),
      )
      if (stolen)
        log(`Orthophoto: ${pluralize(stolen, 'group')} offered to workers that finished early`, 'debug', 'Products')
      return parts
    }

    // A mosaic's labels, of every block before the first is coloured: then it is known what
    // is read of each photo, and which groups read it.
    let labels = [],
      seen = null,
      needs = null
    if (mosaic) {
      labels = await dealGroups(
        'label visit',
        (d, t) =>
          onProgress?.(
            d,
            t,
            msg('progress.label.orthorectifying'),
            PLAN + ((LABELS - PLAN) * d) / Math.max(1, t),
            'orthorectify',
          ),
        (k, list, claims, progress) =>
          workerOrthoLabels([shared, plan, list, claims], { worker: k + 1, onLog: logOf(k + 1), onProgress: progress }),
      )
      seen = { labels: [], users: [], needs: [] }
      needs = createNeeds(input.maps)
      for (const part of labels) {
        for (const l of part.labels) {
          seen.labels[l.block] = l.runs
          seen.users[l.block] = l.users
        }
        needs.merge(part.needs)
      }
      seen.needs = needs.pack()
    }
    const readers = mosaic
      ? plan.groupBlockLists.map((blocks) => unionMaps(blocks.map((bi) => ({ maps: seen.users[bi] ?? [] }))))
      : plan.groupMaps
    const uses = countUses(readers)
    const expected = (mi) => {
      const { bytes, perMapPx } = plan.photoSizes[mi]
      return Math.min(bytes, cutBytesExpected(needs?.of(mi) ?? null, input.maps[mi], perMapPx))
    }
    // The photos in memory reach other workers only through shared memory: without it every
    // photo goes through a temporary file.
    const canShare = !!plan.built
    const photosBytes = [...uses.keys()].reduce((n, mi) => n + expected(mi), 0)
    if (mosaic) {
      const labelBytes = seen.labels.reduce((n, runs) => n + runs.byteLength, 0)
      const memory = fitOrthoLabels(plan.memory, labelBytes, plan.groupBlocks)
      const changed = describeLabelFit(plan.memory, memory)
      if (changed) log(`Orthophoto: ${changed}`, 'info', 'Products')
      // With fewer workers, or where the kernels' copies no longer fit: the workers that
      // labelled go, with what their label pass left behind (a kernel's memory, which it
      // never gives back); the first holds the GeoTIFF.
      if (memory.workers < shares.length || memory.scratch < plan.memory.scratch) {
        shares = dealGroupRuns(
          plan.groupMaps.map((maps) => maps.length),
          memory.workers,
        )
        releaseIdleWorkers({ keep: [0] })
      }
      plan = { ...plan, memory }
    }
    const room = canShare ? plan.memory.photoBytes : 0
    const broker = createPhotoBroker({ uses, limitBytes: room, expected })
    // What the photos take is known now: the run's peak, often below what the plan left them,
    // and its temporary files.
    const peak = orthoPeakBytes(plan.memory, canShare ? photosBytes : 0)
    if (!step.reserve(peak)) throw step.refusal(peak, 'ortho')
    const filesBytes = canShare ? orthoFilesBytes(plan.memory, photosBytes) : photosBytes
    log(
      `Orthophoto: ${formatBytes(photosBytes)} of the photos is read, ${formatBytes(room)} may stay in memory` +
        (filesBytes ? `, about ${formatBytes(filesBytes)} goes to temporary files` : ''),
      'debug',
      'Products',
    )
    const storageLeft = () => watch.during({ kind: 'storage' }, () => navigator.storage?.estimate?.())
    const short = filesBytes ? orthoStorageShortage(filesBytes, await storageLeft()) : null
    if (short) throw short
    // Where the workers share memory they all have the labels, as a group may change hands;
    // else each gets those of its own groups.
    const labelsFor = (list) => {
      if (!mosaic || canShare) return seen
      const own = { ...seen, labels: [], users: [] }
      for (const bi of list.flatMap((gi) => plan.groupBlockLists[gi])) {
        own.labels[bi] = seen.labels[bi]
        own.users[bi] = seen.users[bi]
      }
      return own
    }

    const nBlocks = Math.ceil(width / plan.memory.blockSize) * Math.ceil(height / plan.memory.blockSize)
    // Groups finish their blocks in bursts: the map visits give the time left.
    const blockLines = createBlockProgress(nBlocks, { prefix: 'Orthophoto: ', pacer, eta: false })
    let blocks = 0,
      written = 0
    watch.follow(() => ({ photos: broker.state(), blocks: { sent: blocks, written, of: nBlocks } }))
    const report = () =>
      onProgress?.(
        blocks,
        nBlocks,
        `Orthorectifying… ${blocks} of ${pluralize(nBlocks, 'block')} on ${pluralize(shares.length, 'worker')}`,
        LABELS + ((0.95 - LABELS) * blocks) / nBlocks,
        'orthorectify',
      )
    const run = crypto.randomUUID()
    const links = canShare ? linkWorkers(shares.length) : []
    let lists = 0
    const adds = []
    // What goes wrong between the workers ends the run at once: a worker whose answer did not
    // reach it, or whose block could not be written, would wait for ever.
    let fail
    const failed = new Promise((_, reject) => (fail = reject))
    failed.catch(() => {})
    const orFail =
      (handle) =>
      (...args) => {
        try {
          handle(...args)
        } catch (err) {
          fail(err)
        }
      }
    const coloured = dealGroups('map visit', report, (k, list, claims, progress) => {
      const token = `${run}:${lists++}`,
        worker = k + 1
      // (a reply to a worker that a Cancel ended has nobody to reach)
      const reply = (r) => workerOrthoReply(token, r, worker).catch((err) => isAbort(err) || fail(err))
      // (the first list of each worker brings its ports to the others)
      const ports = links[k]
      links[k] = null
      const share = { claims, mosaic: labelsFor(list), token, filesBytes, links: ports }
      return workerOrthoShare([shared, plan, list, share], {
        worker,
        transfer: ports ?? [],
        onLog: logOf(worker),
        onProgress: progress,
        onPhoto: orFail((what, ...args) => {
          watch.moved(worker)
          if (what !== 'ask' && what !== 'place') return broker[what](...args)
          const [mi, ask, bytes] = args
          const said = what === 'ask' ? broker.ask(mi, worker) : broker.place(mi, bytes)
          Promise.resolve(said).then((answer) => reply({ ask, answer }))
        }),
        onBlock: orFail((b) => {
          // The worker goes on once the block is in the GeoTIFF (its back-pressure).
          watch.moved(worker)
          const add = watch.job(0, workerOrthoCogAdd(b, { worker: 0 }))
          add.then(() => {
            written++
            reply({ written: true })
          }, fail)
          adds.push(add)
          blocks++
          const line = blockLines.finished()
          if (line) log(line, 'info', 'Products')
          report()
        }),
      })
    })
    const parts = await Promise.race([coloured, failed])
    await Promise.race([Promise.all(adds), failed])
    const finished = workerOrthoFinish(
      [
        parts,
        {
          labels: labels.map(({ mapLoads, cacheHits, timings }) => ({ mapLoads, cacheHits, timings })),
          colourMaps: [...uses.keys()],
          photosPeakBytes: broker.peakBytes(),
        },
      ],
      {
        onLog: logOf(0),
        worker: 0,
        onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, 0.95 + 0.05 * (f ?? 0), 'write'),
      },
    )
    return watch.job(0, finished)
  }

  // ── Size before the run (the DEM / Orthophoto dialogs' readout) ───────────────
  // The raster a run with these settings would build, from a ≤ 200 k-point sample of
  // its source in the run's frame, through the same extent rule (dem.js coreExtent) and
  // grid arithmetic (core/products/rasterSize.js) as the worker. An ortho over the DEM
  // is exact; the rest is an estimate (`approx`), as close as the sample's extent and
  // density. → { width, height, gsd, unit, blocks, coarsened, requestedGsd, approx }
  //   | { unavailable: reason } | null (nothing to build from)
  const SIZE_SAMPLE = 200_000
  // The coarse grid of the surveyed area for the size readout, worked out on the page's
  // thread: a quarter of the run's on a side, so a sixteenth of its work.
  const SIZE_AREA_SIDE = 128
  async function estimateRasterSize(kind, given = {}) {
    const settings = stepSettings(kind === 'dem' ? sceneSettings(given) : given)
    const budgetBytes = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    if (kind === 'ortho' && (settings.surface ?? 'dem') === 'dem') {
      const d = dem.value
      if (!d) return null
      const photo = orthoPhotoGsd({ kind: 'dem', grid: { frame: d.frame } })
      const fit = orthoGridFor(orthoDemSurface(d, budgetBytes), { ...settings, photoGsd: photo })
      return (
        fit && {
          ...sizeOf(fit.geom, d.unit),
          coarsened: fit.coarsened,
          requestedGsd: fit.want,
          blocks: true,
          approx: false,
          auto: fit.auto,
          photoGsd: photo,
        }
      )
    }
    // A georeferenced product needs the fit; the estimate never runs one.
    if (settings.crs && settings.crs !== 'local' && validGeoref && validGeoref.value?.crs !== projects.currentCrs) {
      return { unavailable: msg('raster.sizeLater.georef') }
    }
    const basis = await sizeBasis(kind, settings, budgetBytes)
    if (!basis || basis.unavailable) return basis
    if (kind === 'dem') {
      const fit = demGridFor(basis.box, basis.count, { ...settings, autoGsd: basis.autoGsd })
      return (
        fit && {
          ...sizeOf(fit.geom, basis.unit),
          blocks: fit.blocks,
          coarsened: fit.coarsened,
          requestedGsd: fit.requestedGsd,
          approx: true,
          auto: fit.auto ? 'points' : null,
        }
      )
    }
    const fit = orthoGridFor(basis.surface, { ...settings, photoGsd: basis.photoGsd })
    return (
      fit && {
        ...sizeOf(fit.geom, basis.unit),
        coarsened: fit.coarsened,
        requestedGsd: fit.want,
        blocks: true,
        approx: true,
        auto: fit.auto,
        photoGsd: basis.photoGsd,
      }
    )
  }

  // What the sample gives an estimate, before any cell size: the DEM's box and staged
  // point count, or the mesh / plane surface's grid. Sampling (an octree read for a
  // streamed cloud) depends only on the source, frame, extent and points, so it is kept
  // per those and a cell-size edit re-runs only the grid arithmetic.
  let basisMemo = { key: null, value: null }
  async function sizeBasis(kind, settings, budgetBytes) {
    const classes = demPointClasses(settings)
    const src = kind === 'dem' ? (classes ? groundSource.value : demSource.value)?.cloud : demSource.value?.cloud
    const key = JSON.stringify([
      kind,
      settings.surface ?? null,
      settings.crs ?? null,
      settings.extent ?? null,
      kind === 'dem' && demFillsArea(settings),
      settings.fillViews ?? null,
      kind === 'dem' && src ? regionOf(src) : null,
      settings.points ?? null,
      classes,
      settings.surfaceGsd ?? 0,
      kind === 'dem' ? budgetBytes : 0,
      src?.id ?? null,
      src?.count ?? 0,
      !!src?.lod,
      meshCloud.value?.id ?? null,
      dem.value?.createdAt ?? null,
      validGeoref?.value?.evidenceKey ?? null,
      mainSparseCloud.value?.id ?? null,
    ])
    if (basisMemo.key === key) return basisMemo.value
    const value = await computeSizeBasis(kind, settings, src, classes)
    basisMemo = { key, value }
    return value
  }

  async function computeSizeBasis(kind, settings, src, classes) {
    const resolved = await effectiveFrameSpec({ crs: settings.crs })
    const cameras = [...sparseCameras.value.values()]
    if (kind === 'dem') {
      if (!src) return null
      const sample = await demSample(src, classes)
      if (!sample) return { unavailable: msg('raster.sizeLater.sample') }
      if (!sample.n) return null
      const frame = frameFromSpec(resolved.frameSpec, cameras, pointView({ pos: sample.pos, count: sample.n }))
      // As the run: every point, where a Region cuts them.
      const extent = regionOf(src) ? 'all' : settings.extent
      const box = sampleBox(frame, sample.pos, sample.n, extent)
      if (!box) return null
      // The run grids what it staged: every kept point, or from the octree at most maxPoints.
      const { fromOctree, maxPoints } = demStagePlan(src, settings, !!classes)
      const staged = fromOctree ? Math.min(sample.kept, maxPoints) : sample.kept
      const area = sampleArea(src, settings, frame, box, extent)
      if (area) return { box: area.bounds, count: staged, autoGsd: area.autoGsd, unit: resolved.unit }
      return { box, count: staged * box.share, unit: resolved.unit }
    }
    // An ortho over a mesh or plane: that surface's grid, at its own auto cell.
    const payload = await orthoSurfacePayload(settings, resolved, { quiet: true })
    if (!payload) return null
    const frame = frameFromSpec(
      payload.frame,
      payload.cameras ?? [],
      pointView({ pos: payload.framePoints, count: payload.framePointCount }),
    )
    const isMesh = payload.kind === 'mesh'
    const nAll = isMesh ? Math.floor(payload.pos.length / 3) : payload.framePointCount
    const pts = isMesh ? stridedPos(payload.pos, nAll) : { pos: payload.framePoints, n: payload.framePointCount }
    const box = sampleBox(frame, pts.pos, pts.n, payload.settings?.extent)
    if (!box) return null
    // meshSurface / planeSurface: ≈ one vertex (fit point) per cell over the bounds, ≤ 4,096.
    const { minX, minY, maxX, maxY } = box.bounds
    const own =
      payload.settings?.gsd > 0 ? payload.settings.gsd : Math.sqrt(((maxX - minX) * (maxY - minY)) / Math.max(2, nAll))
    const surface = gridGeometry(minX, minY, maxX, maxY, own)
    return surface && { surface, unit: resolved.unit, photoGsd: orthoPhotoGsd(payload) }
  }

  const sizeOf = (g, unit) => ({ width: g.width, height: g.height, gsd: g.gsd, unit: unit ?? 'model' })

  function stridedPos(src, count, keep = null) {
    const stride = Math.max(1, Math.ceil(count / SIZE_SAMPLE))
    const out = new Float64Array(Math.ceil(count / stride) * 3)
    let k = 0,
      seen = 0
    for (let i = 0; i < count; i += stride) {
      seen++
      if (keep && !keep(src[i * 3], src[i * 3 + 1], src[i * 3 + 2], i)) continue
      out[k * 3] = src[i * 3]
      out[k * 3 + 1] = src[i * 3 + 1]
      out[k * 3 + 2] = src[i * 3 + 2]
      k++
    }
    return { pos: out.subarray(0, k * 3), n: k, keptShare: seen ? k / seen : 0 }
  }

  // A sample of what a DEM run stages (region, the chosen classes), in SfM coordinates,
  // and how many points the run keeps (`kept`). Null when the cloud has no positions here
  // and no octree to read.
  async function demSample(src, classes) {
    const r = regionOf(src)
    const inRegion = r ? (x, y, z) => regionContains(r, x, y, z) : null
    // A cloud with no arrays (streamed, or kept in its octree) is sampled by the octree.
    if (!src.pos && src.lod) {
      if (!extractCloudPoints) return null
      const { cloud: flat, plan } = await extractCloudPoints(src, {
        classes,
        fields: 'xyz',
        maxPoints: SIZE_SAMPLE,
        ...(r ? { box: regionCopy(r) } : {}),
      })
      // The coarse levels thin the cloud uniformly, so the share the class and region
      // filters keep of the nodes read (`plan.estimate`, before them) is the cloud's.
      const share = plan?.estimate > 0 ? Math.min(1, flat.count / plan.estimate) : 1
      return { pos: flat.pos, n: flat.count, kept: Math.round(src.count * share) }
    }
    const pos = src.kind === 'dense' ? src.pos : src.points?.pos
    const count = src.kind === 'dense' ? src.count : src.points?.length
    if (!pos || !count) return null
    const cls = classes ? src.attributes?.classification : null
    const classSet = classes ? new Set(classes) : null
    const keep =
      cls || inRegion ? (x, y, z, i) => (!cls || classSet.has(cls[i])) && (!inRegion || inRegion(x, y, z)) : null
    const s = stridedPos(pos, count, keep)
    return { ...s, kept: Math.round(count * s.keptShare) }
  }

  // The sample in the frame, and the box a run grids: the extent rule (Dense core /
  // All points) as the worker's productBounds applies it, then the points inside. →
  // { minX, minY, maxX, maxY (the points inside), share (their fraction), bounds } | null
  function sampleBox(frame, sfmPos, n, extent) {
    const flat = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      const q = frame.fromSfm([sfmPos[i * 3], sfmPos[i * 3 + 1], sfmPos[i * 3 + 2]])
      flat[i * 3] = q[0]
      flat[i * 3 + 1] = q[1]
      flat[i * 3 + 2] = q[2]
    }
    const core = extent === 'all' ? null : coreExtent(flat, n)
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity,
      inside = 0
    for (let i = 0; i < n; i++) {
      const x = flat[i * 3],
        y = flat[i * 3 + 1]
      if (core && (x < core.minX || x > core.maxX || y < core.minY || y > core.maxY)) continue
      inside++
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
    if (!(maxX > minX) || !(maxY > minY)) return null
    return { minX, minY, maxX, maxY, share: inside / n, bounds: core ?? { minX, minY, maxX, maxY }, flat }
  }

  // The surveyed area a DSM's run grids (workers/ops/dem.js demRules), from the sample:
  // its box and the dense core's auto cell, or null where the run has none.
  function sampleArea(src, settings, frame, box, extent) {
    if (!demFillsArea(settings) || src.imported || extent === 'all') return null
    const cameras = productCameras(mainSparseCloud.value).filter((c) => c.surveys)
    const core = cameras.length ? coreExtent(box.flat, box.flat.length / 3) : null
    const region = regionOf(src)
    const area =
      core &&
      surveyArea({
        chunks: [box.flat],
        count: box.flat.length / 3,
        core,
        cameras,
        toSfm: frame.toSfm,
        views: settings.fillViews ?? DEM_DEFAULTS.fillViews,
        inRegion: region ? (P) => regionContains(region, P[0], P[1], P[2]) : null,
        side: SIZE_AREA_SIDE,
      })
    if (!area) return null
    const share = core.inside / (box.flat.length / 3)
    const autoGsd = Math.sqrt(
      ((core.maxX - core.minX) * (core.maxY - core.minY)) / Math.max(1, share * (src.count ?? src.points?.length ?? 1)),
    )
    return { bounds: area.bounds, autoGsd }
  }

  return {
    generateDem,
    orthoSurfacePayload,
    generateOrtho,
    estimateRasterSize,
  }
}
