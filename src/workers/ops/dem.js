// DEM ops: build a DEM (whole or in blocks) from a cloud, a mesh or a plane, and its
// preview. Product helpers shared with the ortho and the DEM tools are in products.js.

import { pointView } from '../../core/products/pointView.ts'
import { fromSfmPacked } from '../../core/products/projection.js'
import { hillshadeRgba } from '../../core/products/colormap.js'
import { demRenderOptions } from '../../core/products/productStyle.js'
import { rasterToPng } from '../rasterPreview.js'
import {
  DEM_BIN_BYTES_PER_POINT,
  demBlockBytes,
  fillArea,
  planDemGrid,
  rasterizeDem,
  demGeometry,
  binDemBlocks,
  rasterizeDemBlock,
  fillEnclosedGaps,
  createSupportOverview,
  demAggregate,
  demHalo,
  demAreaBytes,
  demFillsArea,
  emptyCells,
  ENCLOSED_FILL_BYTES_PER_CELL,
  coreExtent,
} from '../../core/products/dem.js'
import { surveyArea, SURVEY_BYTES } from '../../core/products/demArea.js'
import { regionContains } from '../../core/products/region.js'
import { DEM_DEFAULTS } from '../../core/defaults.user.js'
import { isSharedArray } from '../../core/bigArray.js'
import {
  createCogBuilder,
  geoKeysForEpsg,
  crsTagInfo,
  planCogFromTiles,
  demGdalMetadata,
} from '../../core/products/geotiff.js'
import { DEM_PLANE_MAX, DEM_TILE, demAutoMaxSide } from '../../core/products/rasterSize.js'
import { DEFAULT_BUDGET_BYTES, formatBytes } from '../../core/dense/memBudget.js'
import { unitName as frameUnitName } from '../../core/products/rasterUnits.js'
import { pluralize } from '../../core/textFormat.js'
import { createBlockProgress } from '../../utils/blockProgress.js'
import { deflateTile } from '../deflateTile.js'
import { MAX_ORTHO_SIDE, rebuildFrame, frameDescriptor, productBounds, leftOut } from './productsShared.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { memoryNotice, memoryRefusal } from '../../core/memLedger.js'

// A DEM past DEM_PLANE_MAX is built in blocks of this side.
const DEM_BLOCK = 2048

const budgetOf = (settings) => (settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES)
const bytesOf = (chunks) => chunks.reduce((n, c) => n + c.byteLength, 0)
// The run's plan, before it grids: what it holds in all, and that the median gives way.
const sayMean = (emit, askedBytes, settings) =>
  emit?.('notice', [memoryNotice('dem', msg('memory.change.demMean'), askedBytes, budgetOf(settings))])
const reserve = (emit, bytes) => emit?.('reserve', [{ step: 'dem', bytes }])

const sayUnfilled = (emit, bytes, settings) =>
  emit?.('notice', [memoryNotice('dem', msg('memory.change.demArea'), bytes, budgetOf(settings))])
// The survey of the area did not fit: its gaps are still filled where points surround them.
const sayUnsurveyed = (emit, bytes, settings) =>
  emit?.('notice', [memoryNotice('dem', msg('memory.change.demSurvey'), bytes, budgetOf(settings))])
// What a grid over the surveyed area leaves out (an extent's own line says it for the rest).
function sayLeftOut(emit, label, count, inside) {
  const { text, level } = leftOut(count, inside)
  if (text) emit('log', [`${label}: the surveyed area and the dense core${text}`, level, 'Products'])
}
const sayCut = (emit, label, cut) =>
  cut &&
  emit('log', [
    `${label}: ${cut.toLocaleString('en')} measured cells in small islands away from the dense core and the ` +
      'surveyed area were left out',
    'warn',
    'Products',
  ])
const filledNote = ({ areaFilled, areaBetween, holesFilled }) =>
  areaFilled
    ? ` (${areaFilled} in gaps of the surveyed area, ${areaBetween} of them between surfaces)`
    : holesFilled
      ? ` (${holesFilled} in enclosed gaps)`
      : ''

// The area's fill on a large grid takes seconds: its share, as progress events.
const fillProgress = (emit) => {
  let shown = -1
  return (share) => {
    const pct = Math.floor(100 * share)
    if (pct === shown) return
    shown = pct
    emit('progress', [pct, 100, msg('progress.label.fillGaps')])
  }
}

// What a run's settings and inputs make of the grid: the aggregate, the box its points
// are gridded in, and what fills it. A DSM covers the area its photos survey (demArea.js);
// without cameras, or where they do not look down on the cloud, only the gaps its points
// surround are filled. A DTM and a grid of classes keep their own settings.
// The frame is that of every camera; a disabled photo (`surveys` false) surveys nothing.
function demRules(input, { pos, count, frame, label, unit, emit, heldBytes }) {
  const { settings = {}, cameras = [], region = null, imported = false } = input
  const aggregate = demAggregate(settings)
  const dsm = (settings.points ?? 'all') === 'all'
  const wanted = demFillsArea(settings)
  const inRegion = region ? (P) => regionContains(region, P[0], P[1], P[2]) : null
  const keepAll = settings.extent === 'all'
  const photos = cameras.filter((c) => c.surveys !== false)
  let area = null,
    autoGsd = 0,
    surveyBytes = 0,
    noArea = null // why a DSM that wanted its surveyed area has none
  const core = wanted && !imported && photos.length ? coreExtent(pos, count) : null
  if (imported) noArea = 'an imported cloud has no photos'
  else if (!photos.length) noArea = cameras.length ? 'every photo is disabled' : 'there are no photos'
  else if (!core) noArea = 'the cloud has no extent'
  else if (heldBytes + SURVEY_BYTES > budgetOf(settings)) {
    noArea = 'its survey does not fit in the memory budget'
    sayUnsurveyed(emit, heldBytes + SURVEY_BYTES, settings)
  } else {
    surveyBytes = SURVEY_BYTES
    area = surveyArea({
      chunks: Array.isArray(pos) ? pos : [pos],
      count,
      core,
      cameras: photos,
      toSfm: frame.toSfm,
      views: settings.fillViews ?? DEM_DEFAULTS.fillViews,
      inRegion,
    })
    // The auto cell stays that of the dense core, whatever the area adds around it.
    if (area) autoGsd = Math.sqrt(((core.maxX - core.minX) * (core.maxY - core.minY)) / Math.max(1, core.inside))
    else noArea = 'the photos do not look down on the cloud'
  }
  const cover = !!area && !keepAll
  const bounds = cover ? area.bounds : productBounds(pos, count, settings.extent, label, unit, emit)
  if (cover) {
    const f = (v) => v.toPrecision(4)
    emit('log', [
      `${label}: extent is the surveyed area and the dense core, ` +
        `${f(bounds.maxX - bounds.minX)} × ${f(bounds.maxY - bounds.minY)} ${unit} ` +
        `(the area: cells seen by at least ${settings.fillViews ?? DEM_DEFAULTS.fillViews} photos)`,
      'info',
      'Products',
    ])
  } else if (wanted && !area)
    emit('log', [
      `${label}: no surveyed area (${noArea}); only the gaps the points surround are filled`,
      'info',
      'Products',
    ])
  return {
    aggregate,
    // Only our own photos' matches make the clumps and the scatter taken off (repairSurface).
    fromPhotos: !imported,
    area,
    autoGsd,
    cover,
    keepAll,
    bounds,
    inRegion,
    surveyBytes,
    fillHoles: !!settings.fillHoles || (wanted && !area),
    // A DSM's fill is made on the full grid, a tiled one's too; a DTM's as before.
    whole: dsm,
  }
}

export function makeDemOps() {
  // Colourise + hillshade a DEM height grid to a PNG data URL for the preview.
  // The pixel math is shared with the imported reference-DEM preview
  // (core/products/colormap.js `hillshadeRgba`) so the two look identical.
  async function demPreviewPng(grid, style = null) {
    return rasterToPng(hillshadeRgba(grid, demRenderOptions(style, grid)), grid.width, grid.height)
  }

  // Products ▸ DEM ▸ Symbology… — re-bake the preview PNG from the stored heights in
  // a new style ({ grid: { width, height, data, mask, gsd, zMin, zMax }, style }).
  // The plane arrives as a copy; only the PNG comes back.
  async function demPreview([input]) {
    return { result: { previewBlob: await demPreviewPng(input.grid, input.style) } }
  }

  // Build a DEM: transform the (dense) points into the chosen frame, rasterise a
  // height grid, and bake a hillshaded preview. Pure compute lives in
  // core/{projection,georef,dem}.js. Returns the grid (+ its frame descriptor so
  // the ortho pass reuses the exact same frame).
  async function generateDem([input], { emit }) {
    const { points, cameras = [], frame: frameSpec, settings = {} } = input
    const camMap = new Map(cameras.map((c) => [c.uuid, { R: c.R, t: c.t, K: c.K }]))
    emit('progress', [0, 1, msg('progress.label.projecting')])
    const view = pointView(points)
    const frame = rebuildFrame(frameSpec, camMap, view)

    // Project every point into the frame (z = height), in place: `pos` is one buffer
    // or, for a cloud past one buffer's wall, chunks (core/bufferLimit.js posChunks).
    const pos = points.pos ?? new Float64Array(view.length * 3)
    const chunks = Array.isArray(pos) ? pos : [pos]
    if (points.pos) {
      // Packed points: each chunk through the frame's batched map (projection.js
      // fromSfmPacked), the same numbers without an array per point.
      let left = view.length
      for (const c of chunks) {
        const n = Math.min(left, c.length / 3)
        fromSfmPacked(frame, c, c, n)
        left -= n
        if (!left) break
      }
    } else {
      let ci = 0,
        i = 0
      for (const p of view) {
        const projected = frame.fromSfm(p)
        if (i >= chunks[ci].length) {
          ci++
          i = 0
        }
        const c = chunks[ci]
        c[i++] = projected[0]
        c[i++] = projected[1]
        c[i++] = projected[2]
      }
    }
    // Packed, so the grid's passes run over the buffers (dem.js demGeometry).
    const framed = { pos, count: view.length }

    emit('progress', [0, 1, msg('progress.label.rasterGrid')])
    // The staged points stay alive through the rasterise, so the grid gets what
    // the budget leaves after them.
    const posBytes = bytesOf(chunks)
    const budget = budgetOf(settings) - posBytes
    const unitName = frameUnitName(frame.unit)
    // A DEM of the ground class alone is the bare-earth DTM; say so in the log.
    const label = settings.points === 'ground' ? 'DTM' : 'DEM'
    let rules = demRules(input, { pos, count: view.length, frame, label, unit: unitName, emit, heldBytes: posBytes })
    // A fill of the area that does not fit takes the area's box with it: the grid is
    // planned again on the dense core's.
    const withoutArea = () => ({
      ...rules,
      area: null,
      cover: false,
      bounds: rules.cover ? productBounds(pos, view.length, settings.extent, label, unitName, emit) : rules.bounds,
      fillHoles: !!settings.fillHoles,
    })
    // Past one plane (SAT-3): a grid of more than DEM_PLANE_MAX cells a side is built
    // block by block into a Float32 COG, and the record's plane is its ≤ 4,096 overview.
    // Auto (≈ one point per cell) goes up to demAutoMaxSide, a chosen GSD or long side
    // up to the raster cap (rasterSize.js demGridFor, as the dialog's readout).
    const chosen = settings.gsd > 0 || settings.longSide > 1 // a cell size or a long side in px
    const geometryOf = () => ({
      ...settings,
      aggregate: rules.aggregate,
      fromPhotos: rules.fromPhotos,
      fillHoles: rules.fillHoles,
      bounds: rules.bounds,
      cover: rules.cover,
      autoGsd: rules.autoGsd,
    })
    // The plan of a grid in one piece: a fill the user did not ask for gives way first
    // (planDemGrid).
    const onePiece = (full) => {
      const cells = full.width * full.height
      const enclosed = cells * ENCLOSED_FILL_BYTES_PER_CELL
      const empty = rules.area
        ? emptyCells(pos, view.length, full, { bounds: rules.bounds, covers: rules.area.covers })
        : undefined
      const plan = planDemGrid({
        cells,
        points: full.points.length,
        budget,
        aggregate: rules.aggregate,
        fill: rules.area ? demAreaBytes(cells, empty) : rules.fillHoles ? enclosed : 0,
        keptFill: settings.fillHoles ? enclosed : 0,
      })
      return { ...plan, empty }
    }
    let full, plan
    for (;;) {
      full = demGeometry(framed, { ...geometryOf(), maxGrid: chosen ? MAX_ORTHO_SIDE : demAutoMaxSide() })
      if (full && Math.max(full.width, full.height) > DEM_PLANE_MAX) {
        const built = await generateDemBlocks({
          pos,
          count: view.length,
          full,
          frame,
          frameSpec,
          settings,
          rules,
          label,
          emit,
          chosen,
        })
        if (built) return built
      } else {
        plan = full && onePiece(full)
        if (!rules.area || !plan || (plan.filled && plan.needBytes <= budget)) break
        sayUnfilled(emit, posBytes + plan.askedBytes, settings)
      }
      rules = withoutArea()
    }
    let fillHoles = rules.fillHoles
    if (plan) {
      if (!plan.filled) {
        sayUnfilled(emit, posBytes + plan.askedBytes, settings)
        fillHoles = !!settings.fillHoles
      }
      if (plan.needBytes > budget)
        throw userError(memoryRefusal('dem', posBytes + plan.needBytes, budgetOf(settings), 'dem'))
      if (plan.aggregate !== rules.aggregate) sayMean(emit, posBytes + plan.askedBytes, settings)
      reserve(emit, posBytes + Math.max(plan.needBytes, rules.surveyBytes))
    }
    if (rules.cover && full) sayLeftOut(emit, label, view.length, full.points.length)
    const grid = rasterizeDem(framed, {
      ...geometryOf(),
      fillHoles,
      area: rules.area,
      emptyCells: plan?.empty,
      onProgress: fillProgress(emit),
      inRegion: rules.inRegion,
      toSfm: frame.toSfm,
      keepAll: rules.keepAll,
      memBudgetBytes: budget,
    })
    if (!grid) throw userError(msg('error.demNoGrid', { label }))

    // A rebuild keeps the previous DEM's symbology (an automatic range follows the new
    // heights; a manual one is the user's and stays).
    const previewBlob = await demPreviewPng(grid, settings.style)
    const unitLabel = frameUnitName(frame.unit)
    emit('log', [
      `${label}: ${grid.width}×${grid.height} @ ${grid.gsd.toPrecision(3)} ${unitLabel}/px, ` +
        `z ${grid.zMin.toPrecision(4)}–${grid.zMax.toPrecision(4)}, ` +
        `${grid.count} measured + ${grid.filled} filled cells` +
        `${filledNote(grid)} (${frame.crs}` +
        // A local frame's vertical is an estimate; say which camera signal set it.
        `${frame.crs === 'local' && frame.source ? `, up from ${frame.source}` : ''})`,
      'info',
      'Products',
    ])
    sayCut(emit, label, grid.cut)
    emit('progress', [1, 1, msg('progress.label.done')])

    const result = {
      width: grid.width,
      height: grid.height,
      gsd: grid.gsd,
      originX: grid.originX,
      originY: grid.originY,
      data: grid.data,
      mask: grid.mask,
      support: grid.support,
      zMin: grid.zMin,
      zMax: grid.zMax,
      count: grid.count,
      filled: grid.filled,
      holesFilled: grid.holesFilled,
      areaFilled: grid.areaFilled,
      aggregate: grid.aggregate,
      frame: frameDescriptor(frame, frameSpec),
      crs: frame.crs,
      unit: frame.unit,
      previewBlob,
      ...(settings.style && { style: settings.style }),
    }
    return { result, transfer: [grid.data.buffer, grid.mask.buffer, grid.support.buffer] }
  }

  // A DEM whose grid is past DEM_PLANE_MAX on a side: its blocks (core/products/dem.js
  // binDemBlocks, rasterizeDemBlock) feed a Float32 COG (NaN = nodata), so no full plane
  // exists. The record's `data` / `mask` / `gsd` are the COG's first overview of
  // ≤ DEM_PLANE_MAX, which every plane reader keeps using; `cog` + `fullWidth` /
  // `fullHeight` / `fullGsd` are the DEM.
  // With settings.demShares > 1 and the points in shared memory, the blocks are built on
  // other workers (demBlocks) and come back here (demCogAdd, demFinish): this answers
  // `{ split }` with what they need, and keeps the writer in `demSession`.
  async function generateDemBlocks({ pos, count, full, frame, frameSpec, settings, rules, label, emit, chosen }) {
    const unit = frameUnitName(frame.unit)
    const { bounds } = rules
    // The grid is capped at MAX_ORTHO_SIDE a side, an Auto one at demAutoMaxSide
    // (demGeometry grows the cell to fit); past 4 GiB the stored COG is a BigTIFF.
    // Coarsened never silently.
    const geom = full
    if (geom.gsd > full.requestedGsd * (1 + 1e-6)) {
      const cap = chosen ? MAX_ORTHO_SIDE : demAutoMaxSide()
      emit('log', [
        chosen
          ? `${label}: ${full.requestedGsd.toPrecision(3)} ${unit}/px would need more than ` +
            `${cap.toLocaleString('en')} cells a side; built at ${geom.gsd.toPrecision(3)} ${unit}/px`
          : `${label}: Auto — one point per cell (${full.requestedGsd.toPrecision(3)} ${unit}/px) would need more ` +
            `than ${cap.toLocaleString('en')} cells a side; built at ${geom.gsd.toPrecision(3)} ${unit}/px ` +
            `(set a GSD for a finer one)`,
        chosen ? 'warn' : 'info',
        'Products',
      ])
    }
    // The points and their block lists, and one block beside them, or there is no DEM.
    const chunks = Array.isArray(pos) ? pos : [pos]
    const opts = {
      aggregate: rules.aggregate,
      fromPhotos: rules.fromPhotos,
      fillMethod: settings.fillMethod,
      // The area's fill makes every gap, the small ones too.
      fillRadius: rules.area ? 0 : settings.fillRadius,
      bounds,
      blockSize: DEM_BLOCK,
    }
    const halo = demHalo(opts)
    const least =
      bytesOf(chunks) +
      count * DEM_BIN_BYTES_PER_POINT +
      demBlockBytes({ blockSize: DEM_BLOCK, halo, aggregate: 'mean' })
    if (least > budgetOf(settings)) throw userError(memoryRefusal('dem', least, budgetOf(settings), 'dem'))
    // The plan's lists in shared memory where the points are (other workers may read them).
    const plan = binDemBlocks(pos, count, geom, { ...opts, shared: isSharedArray(Array.isArray(pos) ? pos[0] : pos) })
    const nBlocks = plan.nbx * plan.nby
    // A DSM's gaps are filled on the whole grid: its blocks are gathered in one plane
    // first, where the budget holds it beside a block. From the fill wanted down to none:
    const cells = geom.width * geom.height
    const enclosedPlane = { enclosed: true, planeBytes: cells * (5 + ENCLOSED_FILL_BYTES_PER_CELL) }
    const fills = []
    if (rules.area) {
      const empty = emptyCells(pos, count, geom, { bounds, covers: rules.area.covers })
      fills.push({ area: rules.area, planeBytes: cells * 5 + demAreaBytes(cells, empty) })
      if (settings.fillHoles && rules.whole) fills.push(enclosedPlane)
    } else if (rules.whole && rules.fillHoles) fills.push(enclosedPlane)
    fills.push({ planeBytes: 0 })
    const tried = fills.map((f) => ({
      ...f,
      memory: demBlockPlan({
        chunks,
        plan,
        settings,
        aggregate: opts.aggregate,
        planeBytes: f.planeBytes,
        nBlocks,
      }),
    }))
    // A fill gives way before the aggregate does.
    const fits = (t) => t.memory.bytes <= budgetOf(settings)
    const taken =
      tried.find((t) => fits(t) && t.memory.aggregate === opts.aggregate) ?? tried.find(fits) ?? tried.at(-1)
    if (taken !== tried[0]) sayUnfilled(emit, tried[0].memory.bytes, settings)
    // The area goes with its box: the caller plans the grid again on the dense core's.
    if (rules.area && !taken.area) return null
    if (rules.cover) sayLeftOut(emit, label, count, plan.inside)
    const { area = null, enclosed = false, memory } = taken
    const session = startDemSession({
      geom,
      frame,
      frameSpec,
      settings,
      label,
      unit,
      complete: area
        ? (data, measured, emit) =>
            fillArea(data, measured, geom, area, {
              onProgress: fillProgress(emit),
              fillMethod: settings.fillMethod,
              fillRadius: settings.fillRadius,
              inRegion: rules.inRegion,
              toSfm: frame.toSfm,
              keep: rules.keepAll,
            })
        : null,
      enclosed,
    })
    const { workers } = memory
    opts.aggregate = memory.aggregate
    session.aggregate = memory.aggregate
    if (memory.askedBytes > memory.bytes) sayMean(emit, memory.askedBytes, settings)
    reserve(emit, Math.max(memory.bytes, bytesOf(chunks) + rules.surveyBytes))
    if (workers > 1) {
      session.workers = workers
      demSession = session
      emit('log', [
        `${label}: ${pluralize(nBlocks, 'block')} of ${DEM_BLOCK}² on ${pluralize(workers, 'worker')}`,
        'info',
        'Products',
      ])
      const { aggregate, fromPhotos, fillMethod, fillRadius } = opts
      const blockOpts = { aggregate, fromPhotos, fillMethod, fillRadius }
      return { result: { split: { plan, geom: geomOnly(geom), opts: blockOpts, nBlocks, workers } } }
    }
    const blockProgress = createBlockProgress(nBlocks, { prefix: `${label}: ` })
    emit('progress', [0, 1, msg('progress.label.rasterGridAt', { at: blockProgress.label() })])
    for (let k = 0; k < nBlocks; k++) {
      await session.add(rasterizeDemBlock(pos, plan, geom, k, opts))
      const line = blockProgress.finished()
      if (line) emit('log', [line, 'info', 'Products'])
      emit('progress', [
        k + 1,
        nBlocks,
        msg('progress.label.rasterGridAt', { at: blockProgress.label() }),
        (0.95 * (k + 1)) / nBlocks,
      ])
    }
    return finishDemSession(session, emit)
  }

  // The grid without its points (demGeometry's `points` is an iterable: not posted).
  const geomOnly = ({ points: _p, ...g }) => g

  // How many workers build a split DEM's blocks: the pool's offer (settings.demShares),
  // no more than there are blocks, each with the working memory of its largest window
  // out of what the budget leaves beside the points. Points that are not in shared
  // memory (a page that is not cross-origin isolated) would be copied into every worker:
  // those stay on this one, as a pool of two does.
  // Where not even one fits with the median's figure per point, the mean, as in one piece.
  // → { workers, aggregate, bytes (in all), askedBytes (one worker, as asked) }
  function demBlockPlan({ chunks, plan, settings, aggregate: asked, planeBytes, nBlocks }) {
    const shared = chunks.every(isSharedArray) && isSharedArray(plan.order)
    const offer = shared ? Math.min(settings.demShares ?? 1, nBlocks) : 1
    const { nbx, nby, blockSize: B, halo, start, edgeStart } = plan
    let maxPts = 0
    for (let k = 0; k < nBlocks; k++) {
      const bx = k % nbx,
        by = Math.floor(k / nbx)
      let n = start[k + 1] - start[k]
      for (let ny = Math.max(0, by - 1); ny <= Math.min(nby - 1, by + 1); ny++)
        for (let nx = Math.max(0, bx - 1); nx <= Math.min(nbx - 1, bx + 1); nx++) {
          const j = ny * nbx + nx
          if (j !== k) n += edgeStart[j + 1] - edgeStart[j]
        }
      maxPts = Math.max(maxPts, n)
    }
    const perWorker = (aggregate) => demBlockBytes({ blockSize: B, halo, points: maxPts, aggregate })
    // The block lists: each point's block (4 B) while they are made, and the points in block order.
    const lists = 2 * plan.order.byteLength + plan.edge.byteLength
    const held = bytesOf(chunks) + lists + planeBytes
    const room = budgetOf(settings) - held
    const aggregate = (asked === 'median' || asked === 'surface') && perWorker(asked) > room ? 'mean' : asked
    const workers = Math.max(1, Math.min(offer, Math.floor(room / perWorker(aggregate))))
    return {
      workers,
      aggregate,
      bytes: held + workers * perWorker(aggregate),
      askedBytes: held + perWorker(asked),
    }
  }

  // A tiled DEM's writer: the COG, the support overview and the totals of the blocks added.
  function startDemSession({ geom, frame, frameSpec, settings, label, unit, complete = null, enclosed = false }) {
    const tags = crsTagInfo({ crs: frame.crs, unit: frame.unit })
    const builder = createCogBuilder(
      {
        width: geom.width,
        height: geom.height,
        tileSize: DEM_TILE,
        ArrayType: Float32Array,
        samples: [{ bits: 32, format: 3 }],
        photometric: 1,
        predictor: 3, // floating-point differences: heights compress better and faster
        gdalNoData: 'nan',
        // The heights' unit and statistics, so GIS software styles the file at once.
        gdalMetadata: (stats) => demGdalMetadata({ stats, unit: tags.geographic ? 'm' : frame.unit }),
        pixelScale: [geom.gsd, geom.gsd, 0],
        tiepoint: [0, 0, 0, geom.originX, geom.originY, 0],
        // The heights' datum and unit (settings.verticalDatum: the georeference's).
        geoKeys: geoKeysForEpsg(tags.code, tags.geographic, {
          datum: settings.verticalDatum,
          unit: tags.geographic ? 'm' : frame.unit,
        }),
      },
      { blockSize: DEM_BLOCK, compress: deflateTile, previewMaxDim: DEM_PLANE_MAX },
    )
    // The support plane at the overview the builder keeps (its first level that fits
    // DEM_PLANE_MAX, sized as the COG halves it): the share of measured cells in each.
    const ovLevels = planCogFromTiles({ width: geom.width, height: geom.height, tileSize: DEM_TILE }).levels
    const ovIndex = ovLevels.findIndex((l) => Math.max(l.width, l.height) <= DEM_PLANE_MAX)
    const supportOv = createSupportOverview(ovLevels[ovIndex].width, ovLevels[ovIndex].height, 2 ** ovIndex)
    const totals = { count: 0, filled: 0, zMin: Infinity, zMax: -Infinity, blocks: 0 }
    const write = async (b) => {
      supportOv.add(b)
      await builder.addBlock(b)
      totals.count += b.count
      totals.filled += b.filled
      if (b.zMin < totals.zMin) totals.zMin = b.zMin
      if (b.zMax > totals.zMax) totals.zMax = b.zMax
      totals.blocks++
    }
    // Where the grid is filled as a whole, its blocks are gathered first.
    const plane =
      complete || enclosed
        ? { data: new Float32Array(geom.width * geom.height), measured: new Uint8Array(geom.width * geom.height) }
        : null
    let gathered = 0
    const gather = (b) => {
      for (let r = 0; r < b.height; r++) {
        const at = (b.row0 + r) * geom.width + b.col0
        plane.data.set(b.data.subarray(r * b.width, (r + 1) * b.width), at)
        plane.measured.set(b.measured.subarray(r * b.width, (r + 1) * b.width), at)
      }
      gathered++
    }
    // Blocks are added one at a time, in the order they arrive (the COG takes any order).
    let queue = Promise.resolve()
    const add = (b) => {
      const run = queue.then(() => (plane ? gather(b) : write(b)))
      queue = run.catch(() => {})
      return run
    }
    // The gathered grid, filled, into the GeoTIFF block by block.
    const flush = async (emit) => {
      if (!plane) return {}
      const { data, measured } = plane
      let done
      if (complete) {
        const { filled, between, cut } = complete(data, measured, emit)
        done = { areaFilled: filled, areaBetween: between, cut }
      } else done = { holesFilled: fillEnclosedGaps(data, geom.width, geom.height) }
      for (let row0 = 0; row0 < geom.height; row0 += DEM_BLOCK)
        for (let col0 = 0; col0 < geom.width; col0 += DEM_BLOCK) {
          const width = Math.min(DEM_BLOCK, geom.width - col0),
            height = Math.min(DEM_BLOCK, geom.height - row0)
          const block = { col0, row0, width, height }
          block.data = new Float32Array(width * height)
          block.measured = new Uint8Array(width * height)
          block.count = block.filled = 0
          block.zMin = Infinity
          block.zMax = -Infinity
          for (let r = 0; r < height; r++) {
            const at = (row0 + r) * geom.width + col0
            block.data.set(data.subarray(at, at + width), r * width)
            block.measured.set(measured.subarray(at, at + width), r * width)
          }
          for (let i = 0; i < block.data.length; i++) {
            const z = block.data[i]
            if (Number.isNaN(z)) continue
            if (block.measured[i]) block.count++
            else block.filled++
            if (z < block.zMin) block.zMin = z
            if (z > block.zMax) block.zMax = z
          }
          await write(block)
        }
      totals.blocks = gathered
      return done
    }
    return {
      geom: geomOnly(geom),
      frame,
      frameSpec,
      settings,
      label,
      unit,
      builder,
      supportOv,
      ovLevels,
      ovIndex,
      totals,
      add,
      flush,
      whole: !!plane,
      drain: () => queue,
      workers: 1,
      t0: performance.now(),
    }
  }

  async function finishDemSession(session, emit) {
    const { geom, frame, frameSpec, settings, label, unit, builder, supportOv, ovLevels, ovIndex } = session
    await session.drain()
    const { areaFilled = 0, areaBetween = 0, holesFilled: enclosedFilled = 0, cut = 0 } = await session.flush(emit)
    sayCut(emit, label, cut)
    const res = { ...session.totals }
    if (res.zMin > res.zMax) {
      res.zMin = 0
      res.zMax = 0
    }
    emit('progress', [1, 1, msg('progress.label.writingGeotiff'), 0.96])
    const { parts, preview, levels } = await builder.finish()
    const cog = new Blob(parts, { type: 'image/tiff' })

    // The overview plane: level k of the COG, k halvings of the grid, same origin.
    const k = levels.findIndex((l) => l.width === preview.width && l.height === preview.height)
    const ov = {
      width: preview.width,
      height: preview.height,
      gsd: geom.gsd * 2 ** k,
      originX: geom.originX,
      originY: geom.originY,
      data: preview.data,
    }
    let holesFilled = enclosedFilled
    if (settings.fillHoles && !session.whole) {
      holesFilled = fillEnclosedGaps(ov.data, ov.width, ov.height)
      emit('log', [
        `${label}: enclosed gaps are filled in the ${ov.width}×${ov.height} overview only; ` +
          `the full-resolution grid keeps them open`,
        'warn',
        'Products',
      ])
    }
    const mask = new Uint8Array(ov.width * ov.height)
    let zMin = Infinity,
      zMax = -Infinity
    for (let i = 0; i < mask.length; i++) {
      const z = ov.data[i]
      if (Number.isNaN(z)) continue
      mask[i] = 1
      if (z < zMin) zMin = z
      if (z > zMax) zMax = z
    }
    if (zMin > zMax) {
      zMin = res.zMin
      zMax = res.zMax
    }
    const grid = { ...ov, mask, zMin, zMax }
    // The builder's overview must be the level the support was binned to.
    const support =
      ovLevels[ovIndex].width === ov.width && ovLevels[ovIndex].height === ov.height ? supportOv.finish() : null
    const previewBlob = await demPreviewPng(grid, settings.style)
    emit('log', [
      `${label}: ${geom.width}×${geom.height} @ ${geom.gsd.toPrecision(3)} ${unit}/px in ` +
        `${pluralize(res.blocks, 'block')} of ${DEM_BLOCK}² on ${pluralize(session.workers, 'worker')}, ` +
        `z ${res.zMin.toPrecision(4)}–${res.zMax.toPrecision(4)}, ` +
        `${res.count} measured + ${res.filled} filled cells${filledNote({ areaFilled, areaBetween, holesFilled: enclosedFilled })} ` +
        `(${frame.crs}); GeoTIFF ${formatBytes(cog.size)} ` +
        `in ${((performance.now() - session.t0) / 1000).toFixed(1)} s, overview ${ov.width}×${ov.height} @ ` +
        `${ov.gsd.toPrecision(3)} ${unit}/px`,
      'info',
      'Products',
    ])
    emit('progress', [1, 1, msg('progress.label.done')])
    const result = {
      width: ov.width,
      height: ov.height,
      gsd: ov.gsd,
      originX: ov.originX,
      originY: ov.originY,
      data: ov.data,
      mask,
      ...(support && { support }),
      zMin: res.zMin,
      zMax: res.zMax,
      count: res.count,
      filled: res.filled + (session.whole ? 0 : holesFilled),
      holesFilled,
      areaFilled,
      aggregate: session.aggregate,
      cog,
      fullWidth: geom.width,
      fullHeight: geom.height,
      fullGsd: geom.gsd,
      tileSize: DEM_TILE,
      frame: frameDescriptor(frame, frameSpec),
      crs: frame.crs,
      unit: frame.unit,
      previewBlob,
      ...(settings.style && { style: settings.style }),
    }
    return { result, transfer: [ov.data.buffer, mask.buffer, ...(support ? [support.buffer] : [])] }
  }

  // The planning worker's split DEM: its writer and totals (startDemSession).
  let demSession = null

  // A split DEM's blocks, on one of the other workers: it takes the next block from the
  // shared counter `next` (Int32Array, shared memory) until none is left, and sends each
  // as a 'block' event (its arrays transferred). `pos` and the plan's lists are the
  // planning worker's, in shared memory. → { blocks } (how many this worker built)
  async function demBlocks([pos, plan, geom, opts, next], { emit }) {
    const nBlocks = plan.nbx * plan.nby
    let blocks = 0
    for (let k = Atomics.add(next, 0, 1); k < nBlocks; k = Atomics.add(next, 0, 1)) {
      const b = rasterizeDemBlock(pos, plan, geom, k, opts)
      emit('block', [b], [b.data.buffer, b.measured.buffer])
      blocks++
    }
    return { result: { blocks } }
  }

  // A block of a split DEM, into the planning worker's GeoTIFF.
  async function demCogAdd([b]) {
    if (!demSession) throw new Error('demCogAdd: no DEM in progress on this worker')
    await demSession.add(b)
    return { result: true }
  }

  // The end of a split DEM, on the planning worker: the GeoTIFF finished and the record
  // generateDem returns.
  async function demFinish(_args, { emit }) {
    const session = demSession
    demSession = null
    if (!session) throw new Error('demFinish: no DEM in progress on this worker')
    return finishDemSession(session, emit)
  }

  return {
    generateDem,
    demPreview,
    demBlocks,
    demCogAdd,
    demFinish,
  }
}
