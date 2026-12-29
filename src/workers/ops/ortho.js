// Orthophoto ops: the single and the tiled ortho, and the split run (plan, labels, shares,
// COG assembly). `rasterize` (injected) decodes the source photos. Product helpers
// shared with the DEM ops are in products.js.

import { readDepthPlanes } from '../../core/dense/depthFileReader.js'
import { rasterToPng } from '../rasterPreview.js'
import { orthorectifyTiled, orthoMapPxPerCell, orthoBlockSize, needsCost } from '../../core/products/ortho.js'
import { kernelGroupMost, lensBlock } from '../../core/products/orthoKernel.js'
import {
  describeLabelFit,
  fitOrthoLabels,
  orthoFilesBytes,
  orthoPeakBytes,
  orthoStorageShortage,
  planOrthoMemory,
} from '../../core/products/orthoMemory.js'
import { createNeeds, cutBytesExpected, needsBytes, wholeCutBytes } from '../../core/products/orthoCrops.js'
import { dealGroupRuns } from '../../core/products/orthoPlan.js'
import { createChunkStore, createPhotoClient } from '../../core/products/orthoPhotos.js'
import { createOpenWork } from '../../core/products/orthoWatch.js'
import { orthoSpill } from '../../utils/opfs/orthoSpill.js'
import { isPyramid } from '../rasterSource.js'
import { sharedArrays } from '../../core/bigArray.js'
import { RASTER_TUNING } from '../../core/tuning.js'
import { MAX_SEAM_CELLS, gainStep, surveyOwnColour, surveyStepCells } from '../../core/products/orthoMosaic.js'
import { makeSampleMap } from '../../core/sfm/displayFrame.js'
import { packRgb } from '../../core/products/undistort.js'
import { describeOrthoStats, createOrthoStats } from '../../core/eval/orthoStats.js'
import { meshSurface, planeSurface } from '../../core/products/surface.js'
import { createCogBuilder, geoKeysForEpsg, crsTagInfo } from '../../core/products/geotiff.js'
import { ORTHO_TILE, orthoGridFor } from '../../core/products/rasterSize.js'
import { isBufferAllocationFailure } from '../../core/bufferLimit.js'
import { DEFAULT_BUDGET_BYTES, formatBytes } from '../../core/dense/memBudget.js'
import { unitName as frameUnitName } from '../../core/products/rasterUnits.js'
import { nounFor, ordinal, pluralize } from '../../core/textFormat.js'
import { createBlockProgress, createStepProgress, createLogPacer } from '../../utils/blockProgress.js'
import { deflateTile } from '../deflateTile.js'
import { MAX_ORTHO_SIDE, readDemGrid, rebuildFrame, frameDescriptor, productBounds } from './productsShared.js'
import { msg, userError } from '../../core/i18n/msg.js'
import { createSourceIndex } from '../../core/products/orthoSourceIndex.js'
import { memoryNotice, memoryRefusal } from '../../core/memLedger.js'

// The browser refusing memory, however it says it: V8's RangeError, a canvas's "Out of
// memory at ImageData creation", a Blob read's NotReadableError (core/bufferLimit.js), or
// an image decode that "could not be decoded" under the same pressure (quarry run 2; a
// truly broken photo then fails its one retry too and falls back as before).
const isOutOfMemory = (err) =>
  isBufferAllocationFailure(err) ||
  /out of memory|array buffer allocation failed|requested file could not be read|could not be decoded/i.test(
    err?.message ?? '',
  )

// The ortho's source photos (plan-ortho-mosaic O1). `images` comes from the store, one
// per depth map: { uuid, name, url, K (the camera's full-resolution K), dist, selfCal,
// fiducial, rs, refraction }. Returns orthorectifyStreamed's loadImage(mi, map): the photo decoded at
// native resolution plus the depth-map-pixel → photo-pixel map, built exactly as dense
// built the depth map (same makeSampleMap chain; the map's K fixes its working scale).
// Null when there are no photos; a photo that fails to decode falls back to the
// depth map's own colour for that map, logged.
function photoMap(im, m, srcScale) {
  const outScale = [m.K.fx / im.K.fx, m.K.fy / im.K.fy]
  const params = {
    K: im.K,
    dist: im.dist,
    selfCal: im.selfCal,
    fiducial: im.fiducial,
    rs: im.rs ?? null,
    refraction: im.refraction ?? null,
    outScale,
    srcScale,
  }
  const base = makeSampleMap(params)
  // A fisheye's depth map sits on a widened canvas (dense undistortRaster): its
  // principal point is shifted by the pad, so shift its pixels back first.
  const ox = im.dist?.fisheye ? m.K.cx - ((im.K.cx + 0.5) * outScale[0] - 0.5) : 0
  const oy = im.dist?.fisheye ? m.K.cy - ((im.K.cy + 0.5) * outScale[1] - 0.5) : 0
  if (ox || oy) return (u, v) => base(u - ox, v - oy)
  // The same chain as the mosaic's kernel reads it (null: it samples in JavaScript).
  if (base) base.lens = lensBlock(params)
  return base
}
// `during(what, work)`: createOpenWork's, for a run that stands still.
function makePhotoLoader(images, rasterize, emit, during) {
  if (!images?.length || !rasterize) return null
  const byUuid = new Map(images.map((im) => [im.uuid, im]))
  // `rethrowOutOfMemory`: a decode the browser refused memory for throws (err.outOfMemory)
  // instead of falling back, so the caller can make room and try again.
  const load = (mi, ...args) => during({ kind: 'decode', photo: mi }, () => decode(mi, ...args))
  const decode = async (mi, m, mapPxPerCell, { rethrowOutOfMemory = false } = {}) => {
    const im = byUuid.get(m.uuid)
    if (!im) {
      load.fellBack++
      return null
    }
    try {
      // Decode no finer than ~2 photo pixels per ortho cell (bilinear needs no more),
      // never above native: a coarse ortho then pays a fraction of the decode.
      const s = m.K.fx / im.K.fx // depth-map pixels per native photo pixel
      const scale = mapPxPerCell > 0 ? Math.min(1, (2 * s) / mapPxPerCell) : 1
      const nativeMax = Math.max(m.width, m.height) / s
      const r = await rasterize(im.url, scale < 1 ? Math.ceil(nativeMax * scale) : Infinity)
      load.scaleSum += r.scale
      const scaled = r.scaleXY ?? r.scale
      load.decoded++
      return {
        data: packRgb(r.data),
        channels: 3,
        width: r.width,
        height: r.height,
        scale: scaled,
        map: photoMap(im, m, scaled),
      }
    } catch (err) {
      if (rethrowOutOfMemory && isOutOfMemory(err))
        throw Object.assign(new Error(err?.message ?? String(err)), { outOfMemory: true })
      emit('log', [
        `Orthophoto: ${im.name ?? m.uuid} — source photo unavailable (${err?.message ?? err}); ` +
          'using its depth-map colour',
        'warn',
        'Products',
      ])
      load.fellBack++
      return null
    }
  }
  load.decoded = 0
  load.scaleSum = 0
  load.fellBack = 0
  // The map of a photo another worker decoded, at the scale it was decoded at.
  load.mapOf = (mi, m, { scale }) => photoMap(byUuid.get(m.uuid), m, scale)
  return load
}

// Workers can read each other's memory only on a cross-origin isolated page.
const canShare = () => typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated !== false
const sharedBytes = (n) => new Uint8Array(new SharedArrayBuffer(n))
const bytesOf = (a) => a?.byteLength ?? 0

// The run's temporary files for photos (utils/opfs/orthoSpill.js), a read the browser
// refuses memory for told apart as the loader tells a decode. `during` as makePhotoLoader's.
function spillFiles(folder, during) {
  const files = orthoSpill(folder)
  return {
    write: (mi, bytes) => during({ kind: 'writeCut', photo: mi }, () => files.write(mi, bytes)),
    async read(file, mi) {
      try {
        return await during({ kind: 'readCut', photo: mi }, () => files.read(file))
      } catch (err) {
        throw isOutOfMemory(err) ? Object.assign(new Error(err.message), { outOfMemory: true }) : err
      }
    },
  }
}

// The run's projected peak, told to the page: its plan with `photos` bytes kept of the
// photos, which are known only once a mosaic's cells are labelled.
const reserve = (emit, memory, photos) => emit('reserve', [{ step: 'ortho', bytes: orthoPeakBytes(memory, photos) }])

// The ortho's preview is at most 2,048 px a side (the viewers draw the tiles for detail).
const PREVIEW_MAX = 2048

// Cells whose source label differs from their right or lower neighbour's, in magenta.
function paintSeams(rgba, labels, w, h) {
  for (let r = 0; r < h; r++)
    for (let c = 0; c < w; c++) {
      const i = r * w + c,
        l = labels[i]
      if (l === 0xffff) continue
      const right = c + 1 < w ? labels[i + 1] : l,
        down = r + 1 < h ? labels[i + w] : l
      if ((right !== l && right !== 0xffff) || (down !== l && down !== 0xffff)) rgba.set([255, 0, 255, 255], 4 * i)
    }
}

// A photo's size at the scale the loader decodes it for a map with `mapPxPerCell` (about 2
// photo px per ortho cell, makePhotoLoader). Without its size in the image, its
// full-resolution K puts the principal point near the centre: 2·cx × 2·cy is about it.
// → { native, px, perMapPx, bytes } (pixels, decoded pixels, the same per depth-map pixel
//   along a side, and the most that is kept of the decoded photo)
function photoSize(im, m, mapPxPerCell) {
  if (!im?.K) return { native: 0, px: 0, perMapPx: 0, bytes: 0 }
  const w = im.width > 0 ? im.width : Math.ceil(2 * im.K.cx),
    h = im.height > 0 ? im.height : Math.ceil(2 * im.K.cy)
  const s = m.K.fx / im.K.fx
  const scale = mapPxPerCell > 0 ? Math.min(1, (2 * s) / mapPxPerCell) : 1
  const sw = Math.min(w, Math.ceil(w * scale) + 1),
    sh = Math.min(h, Math.ceil(h * scale) + 1)
  return { native: w * h, px: sw * sh, perMapPx: scale / s, bytes: wholeCutBytes(sw, sh) }
}
// What one decode holds at its peak (compute.worker.js rasterize): the file, the whole
// photo as a bitmap, and at the decode's scale a canvas and the pixels read back from it,
// 4 B a pixel each; the canvas goes only when the collector takes it. A pyramid reads its
// tiles instead, of a level at most one step finer (4 times the pixels) than asked.
const FILE_BYTES_PER_PX = 0.6
function decodeBytes(im, m, mapPxPerCell) {
  const { native, px } = photoSize(im, m, mapPxPerCell)
  if (isPyramid(im?.url)) return 4 * Math.min(native, 4 * px) + 4 * px
  return native * (4 + FILE_BYTES_PER_PX) + 8 * px
}

// The error of a run whose files do not fit in the browser's storage, before it needs them.
async function checkStorage(bytes, during) {
  const estimate =
    bytes > 0 ? await during({ kind: 'storage' }, () => globalThis.navigator?.storage?.estimate?.()) : null
  const short = orthoStorageShortage(bytes, estimate)
  if (short) throw short
}

// The planning worker's surface as all the workers read it: in shared memory, where they can.
function shareGrid({ data, mask, ...grid }) {
  const [sharedData, sharedMask] = sharedArrays(
    [
      [Float32Array, data.length],
      [Uint8Array, mask.length],
    ],
    { minBytes: 0 },
  )
  sharedData.set(data)
  sharedMask.set(mask)
  return { ...grid, data: sharedData, mask: sharedMask }
}

// Ortho ops over the injected photo decoder.

// The bar's share of rasterising a mesh surface before the photos (the photos take the
// most of an ortho's time).
const ORTHO_SURFACE_SHARE = 0.1

// `loadKernel` (injected): → the mosaic's WebAssembly kernel, or null where it cannot be
// loaded (core/products/orthoKernel.js loadOrthoKernel).
export function makeOrthoOps({ rasterize, loadKernel = null } = {}) {
  // This worker's open operations, for the page to ask when the run stands still
  // (core/products/orthoWatch.js): every wait for the browser, the page or another worker.
  const open = createOpenWork()

  // Build the height grid the ortho walks, from whichever surface the user chose.
  // Ortho needs a height per ground cell — the DEM is only one way to get one, and
  // it is the holey one (see core/products/surface.js). `surface` is one of:
  //   { kind:'dem',   grid }                       — the built DEM, frame included
  //   { kind:'mesh',  frame, pos, idx }            — SfM-world verts + indices
  //   { kind:'plane', frame, pos, count }          — SfM-world points (flat xyz)
  // Mesh/plane arrive in SfM world coords and are projected into the frame here,
  // exactly as generateDem does, so all three grids share one convention. Their
  // frame spec may be a bare { kind:'local' } REQUEST rather than a resolved
  // descriptor, so they also carry `cameras` + `framePoints` — buildLocalFrame
  // derives the up-vector and origin from the scene and cannot run without them.
  // `surface.built`: the grid another worker of the run made (orthoPlan), in shared memory;
  // only the frame is made here, from the same spec.
  function buildSurfaceGrid(surface, emit) {
    const kind = surface?.kind
    if (kind === 'dem') {
      return { grid: surface.built ?? surface.grid, frame: rebuildFrame(surface.grid.frame), label: 'DEM' }
    }
    // Only an unresolved spec needs the scene; a descriptor resolves on its own.
    const needsScene = !(surface.frame?.kind === 'similarity' || surface.frame?.origin)
    const fp = surface.framePoints
    const framePts = new Array(needsScene ? (surface.framePointCount ?? 0) : 0)
    for (let i = 0; i < framePts.length; i++) {
      framePts[i] = { x: fp[i * 3], y: fp[i * 3 + 1], z: fp[i * 3 + 2] }
    }
    const camMap = new Map(needsScene ? (surface.cameras ?? []).map((c) => [c.uuid, { R: c.R, t: c.t, K: c.K }]) : [])
    const frame = rebuildFrame(surface.frame, camMap, framePts)
    if (surface.built) return { grid: surface.built, frame, label: kind }
    if (kind === 'mesh') {
      emit('progress', [0, 1, msg('progress.label.rasterMesh'), 0, 'surface'])
      const n = Math.floor(surface.pos.length / 3)
      // Float64: these are absolute frame/CRS coordinates — at polar-stereographic
      // magnitudes (~2.5e6 m) Float32 steps are 0.25 m and the surface snaps.
      const framed = new Float64Array(surface.pos.length)
      for (let i = 0; i < n; i++) {
        const [x, y, z] = frame.fromSfm([surface.pos[i * 3], surface.pos[i * 3 + 1], surface.pos[i * 3 + 2]])
        framed[i * 3] = x
        framed[i * 3 + 1] = y
        framed[i * 3 + 2] = z
      }
      const unitName = frameUnitName(frame.unit)
      const bounds = productBounds(framed, n, surface.settings?.extent, 'Ortho (mesh surface)', unitName, emit)
      const grid = meshSurface(
        { pos: framed, idx: surface.idx },
        { ...(surface.settings ?? {}), bounds },
        (done, total) =>
          emit('progress', [
            done,
            total,
            msg('progress.label.rasterMesh'),
            (ORTHO_SURFACE_SHARE * done) / total,
            'surface',
          ]),
      )
      if (!grid) throw new Error('Orthophoto: the mesh has no triangles to rasterise')
      emit('log', [
        `Orthophoto: mesh surface ${grid.width}×${grid.height} @ ` +
          `${grid.gsd.toPrecision(3)} ${frameUnitName(frame.unit)}/px from ` +
          `${grid.triangles.toLocaleString('en')} triangles, ${grid.count} cells with height`,
        'info',
        'Products',
      ])
      return { grid: { ...grid, frame: frameDescriptor(frame, surface.frame) }, frame, label: 'mesh' }
    }
    if (kind === 'plane') {
      emit('progress', [0, 1, msg('progress.label.fittingPlane')])
      const framed = new Array(surface.count)
      for (let i = 0; i < surface.count; i++) {
        const [x, y, z] = frame.fromSfm([surface.pos[i * 3], surface.pos[i * 3 + 1], surface.pos[i * 3 + 2]])
        framed[i] = { x, y, z }
      }
      const flat = new Float64Array(surface.count * 3)
      for (let i = 0; i < surface.count; i++) {
        flat[i * 3] = framed[i].x
        flat[i * 3 + 1] = framed[i].y
      }
      const unitName = frameUnitName(frame.unit)
      const bounds = productBounds(
        flat,
        surface.count,
        surface.settings?.extent,
        'Ortho (plane surface)',
        unitName,
        emit,
      )
      const grid = planeSurface(framed, { ...(surface.settings ?? {}), bounds })
      if (!grid) throw userError(msg('error.orthoNoPlane'))
      const p = grid.plane
      emit('log', [
        `Orthophoto: plane surface ${grid.width}×${grid.height} @ ` +
          `${grid.gsd.toPrecision(3)} ${frameUnitName(frame.unit)}/px — ` +
          `slope ${(Math.hypot(p.a, p.b) * 100).toFixed(1)}%, residual RMS ` +
          `${p.rms.toPrecision(3)} over ${p.n.toLocaleString('en')} points` +
          (p.dropped ? ` (${p.dropped.toLocaleString('en')} outliers dropped)` : ''),
        'info',
        'Products',
      ])
      return { grid: { ...grid, frame: frameDescriptor(frame, surface.frame) }, frame, label: 'plane' }
    }
    throw new Error(`Orthophoto: unknown surface "${kind}"`)
  }

  // Build an orthophoto by reprojecting each surface cell into the cached depth
  // maps (their depth planes double as occlusion z-buffers; their RGB planes
  // supply the colour). Pure compute lives in core/products/{ortho,surface}.js.
  // The ortho is computed block by block (core/products/ortho.js orthorectifyTiled)
  // and each block goes straight into a Cloud-Optimized GeoTIFF (core/products/
  // geotiff.js createCogBuilder), so no full-resolution plane exists anywhere: the
  // ortho's grid can be far finer than its ≤ 4,096 surface. The stored COG is the
  // ortho — the viewer and the map draw its tiles, exports copy or stream it.
  // ── Orthophoto ────────────────────────────────────────────────────────────────
  // One run (generateOrtho), or split over pool workers by the store
  // (reconstruction/productRuns.js): orthoPlan on one worker (the survey, the memory plan
  // and the group size, and the GeoTIFF writer it keeps for the run); on the others, for a
  // mosaic, orthoLabels (each a run of the groups: which photo each cell takes, and what is
  // read of each photo), then orthoShare (again a run of the groups each: the colour, the
  // blocks sent back as events); orthoCogAdd for each block on the planning worker,
  // orthoFinish there. Every block computes what it computes in one run
  // (core/products/ortho.js), so the ortho is the same bits either way.

  // Everything a run needs before orthorectifyTiled: the surface and the ortho grid, the
  // memory plan, the loaders. `split`: the most workers that take blocks beside this one,
  // which plans and writes (0: this one builds the ortho). `plan`: the plan's memory
  // (orthoPlan), for a worker that takes blocks: it plans nothing again and says nothing.
  async function orthoSetup(input, emit, { split = 0, plan = null } = {}) {
    const quiet = !!plan
    const say = quiet ? () => {} : (m, l = 'info') => emit('log', [m, l, 'Products'])
    const { surface, maps, streamed = false, settings = {} } = input
    // A block-built DEM surface (SAT-3) is read from its COG, as fine as the memory
    // budget allows (a fifth of it for the Float32 heights + mask), not its overview.
    if (surface?.kind === 'dem' && surface.grid?.cog && !surface.built) {
      const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
      const g = surface.grid
      const read = await open.during({ kind: 'readSurface' }, () => readDemGrid(g, null, Math.floor(budget / 5 / 5)))
      say(
        `Orthophoto: DEM surface read from its GeoTIFF at ${read.width}×${read.height} @ ${read.gsd.toPrecision(3)}` +
          `${read.level ? ` (level ${read.level}; the full ${g.fullWidth}×${g.fullHeight} grid exceeds the memory budget)` : ' (full resolution)'}`,
        read.level ? 'warn' : 'info',
      )
      if (read.level && !quiet) {
        // A height and its mask, 5 B a cell, a fifth of the budget at most.
        const need = g.fullWidth * g.fullHeight * 25
        emit('notice', [memoryNotice('ortho', msg('memory.change.demSurface'), need, budget)])
      }
      surface.grid = { ...read, frame: g.frame }
    }
    const built = buildSurfaceGrid(surface, quiet ? () => {} : emit)
    const { frame, label } = built
    // What the surface was made of goes, and with a shared copy the grid it was made as, or
    // the run would hold both.
    const setup = quiet ? 0 : 3 * bytesOf(surface.pos) + bytesOf(surface.idx) + bytesOf(surface.framePoints)
    if (split && canShare()) {
      built.grid = shareGrid(built.grid)
      if (surface.grid) surface.grid = { frame: surface.grid.frame }
    }
    if (surface.kind !== 'dem') surface.pos = surface.idx = surface.framePoints = null
    const unit = frameUnitName(frame.unit)
    // The ortho's own GSD is independent of the surface's: a coarse surface is
    // plenty for reprojection while the ortho wants image resolution. Its heights are
    // sampled from the surface per block, never resampled into a full-size copy.
    // A cell size or a long side in px (`longSide`), else the surface's own cells, capped
    // at MAX_RASTER_SIDE a side (coarsened never silently); past 4 GiB the stored COG is
    // a BigTIFF. rasterSize.js orthoGridFor, as the dialog's readout computes it.
    const { geom, want, auto } = orthoGridFor(built.grid, settings)
    const photos =
      auto === 'photos'
        ? ` — Auto: ${(geom.gsd / settings.photoGsd).toPrecision(2)} photo px a cell (the photos ≈ ` +
          `${settings.photoGsd.toPrecision(3)} ${unit}/px)`
        : ''
    if (!geom.identity || photos) {
      say(
        `Orthophoto: ${geom.width.toLocaleString('en')}×${geom.height.toLocaleString('en')} @ ${geom.gsd.toPrecision(3)} ${unit}/px ` +
          `over the ${label} surface (${built.grid.width}×${built.grid.height} @ ${built.grid.gsd.toPrecision(3)} ${unit}/px)` +
          photos,
      )
    }
    if (want > 0 && geom.gsd > want * (1 + 1e-6)) {
      const side = Math.ceil((Math.max(geom.width, geom.height) * geom.gsd) / want)
      say(
        `Orthophoto: the requested ${want.toPrecision(3)} ${unit}/px would need ~${side.toLocaleString('en')} px on the long side; ` +
          `a raster is at most ${MAX_ORTHO_SIDE.toLocaleString('en')} px a side, so this one is ${geom.gsd.toPrecision(3)} ${unit}/px. ` +
          'Limit the area (Tools ▸ Model ▸ Region, then rebuild the surface) for a finer GSD.',
        'warn',
      )
    }

    const { width, height } = geom
    const photoOf = new Map((input.images ?? []).map((im) => [im.uuid, im]))
    let zSum = 0,
      zN = 0
    for (let i = 0; i < built.grid.data.length; i += 97) {
      const z = built.grid.data[i]
      if (Number.isFinite(z)) {
        zSum += z
        zN++
      }
    }
    const pxPerCell = orthoMapPxPerCell(geom, frame.toSfm, zN ? zSum / zN : 0)
    // What the blocks read of a map: its depth, the cost where the blend or its gate uses it,
    // and its own colour where it has no photo (a photo that fails to decode adds its own).
    const cost = needsCost(settings)
    const mapBytes = (m) => m.width * m.height * (4 + (cost ? 4 : 0) + (rasterize && photoOf.has(m.uuid) ? 0 : 3))
    const memory = plan?.memory ?? planMemory()
    function planMemory() {
      const sum = (list) => list.reduce((n, v) => n + v, 0),
        most = (list) => list.reduce((n, v) => Math.max(n, v), 0)
      const surveys = settings.blend === 'mosaic' && (settings.colourBalance || settings.seamline === 'graphcut')
      const step = surveys ? surveyStepCells(width, height, settings) : 0
      const kept = maps.map((m) => photoSize(photoOf.get(m.uuid), m, pxPerCell(m)).bytes)
      const normalBlock = orthoBlockSize(width, height)
      const perPoint = gainStep(width, height) ** 2 // cells
      const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : Infinity
      const cells = built.grid.width * built.grid.height
      const fit = planOrthoMemory({
        budget,
        most: Math.max(1, split),
        split: split > 0,
        width,
        height,
        settings,
        normalBlock,
        shared: canShare(),
        surface: cells * 5,
        setup,
        // The maps of a project whose depth maps are not saved: this worker got a copy of them.
        fixed: streamed ? 0 : sum(maps.map((m) => m.width * m.height * 11)),
        preview: Math.min(width, PREVIEW_MAX) * Math.min(height, PREVIEW_MAX) * 4,
        marks: needsBytes(maps),
        map: streamed ? most(maps.map(mapBytes)) : 0,
        maps: streamed ? sum(maps.map(mapBytes)) : 0,
        surveyMap: streamed && surveys ? most(maps.map((m) => m.width * m.height * (cost ? 11 : 7))) : 0,
        surveyDecode: surveys
          ? most(
              maps.map((m) => {
                const per = pxPerCell(m)
                return surveyOwnColour(per, step) ? 0 : decodeBytes(photoOf.get(m.uuid), m, per * step)
              }),
            )
          : 0,
        // The lattice cells a map covers: its pixels, at its pixels a cell.
        // The depth map and the photo's cut that a visit copies into the kernel.
        scratch:
          loadKernel && settings.blend === 'mosaic' && !cost
            ? most(maps.map((m) => m.width * m.height * 4)) + most(kept)
            : 0,
        sightings: sum(
          maps.map((m) => Math.min(width * height, (m.width * m.height) / (pxPerCell(m) || 1) ** 2) / perPoint),
        ),
        decode: most(maps.map((m) => decodeBytes(photoOf.get(m.uuid), m, pxPerCell(m)))),
        photo: most(kept),
        photos: sum(kept),
        prefetch: RASTER_TUNING.orthoPhotoPrefetch,
        waiting: RASTER_TUNING.orthoBlocksWaiting,
      })
      if (!fit.ok) throw userError(memoryRefusal('ortho', fit.needBytes, budget, 'ortho'))
      const { parts, ...rest } = fit.plan
      // Without copies planned the run opens no kernel (openKernel), and says why.
      if (loadKernel && settings.blend === 'mosaic' && !rest.scratch)
        say(
          `Orthophoto: computing in JavaScript, ${cost ? 'for a limit on the matching cost' : "as the memory budget has no room for the WebAssembly kernels' copies"}`,
        )
      say(
        `Orthophoto: planned peak ${formatBytes(rest.bytes)}${budget < Infinity ? ` of the ${formatBytes(budget)} it may use` : ''}: ` +
          Object.entries({
            'surface': parts.surfaces,
            'blocks': parts.blocks,
            'photo decodes': parts.decodes,
            'depth maps': parts.maps,
            'decoded photos': parts.photos,
            'the rest': parts.rest,
          })
            .map(([k, v]) => `${k} ${formatBytes(v)}`)
            .join(', ') +
          `; ${pluralize(rest.workers, 'worker')}, blocks of ${rest.blockSize}², ` +
          `${pluralize(rest.photoPrefetch, 'photo')} decoded ahead`,
      )
      return rest
    }
    // A map's planes are cached across the blocks that see it.
    const loadMap = streamed
      ? (i, { rgb = false, depth = true } = {}) =>
          open.during({ kind: 'readMap', photo: i }, async () => ({
            ...(await readDepthPlanes(maps[i], { depth, cost: depth && cost, rgb })),
            masked: maps[i].masked,
          }))
      : async (i) => maps[i]
    const loadImage = makePhotoLoader(input.images, rasterize, emit, open.during)
    // The mosaic's gain fit and graph-cut survey read every photo once more, coarse (a
    // gain needs means, a coarse seam grid no detail); their own loader keeps the decode
    // figures below about the colour pass.
    const loadStatsImage =
      settings.blend === 'mosaic' && (settings.colourBalance || settings.seamline === 'graphcut')
        ? makePhotoLoader(input.images, rasterize, emit, open.during)
        : null
    return {
      settings,
      maps,
      streamed,
      built,
      frame,
      label,
      unit,
      geom,
      width,
      height,
      memory,
      blockSize: memory.blockSize,
      photoOf,
      pxPerCell,
      mapBytes,
      loadMap,
      loadImage,
      loadStatsImage,
      spill: input.spillFolder ? spillFiles(input.spillFolder, open.during) : null,
      warn: (text) => emit('log', [`Orthophoto: ${text}`, 'warn', 'Products']),
    }
  }

  // The options orthorectifyTiled runs with: blocks in groups, map-major inside (P6),
  // sized by replaying the visits through the cache; each block of a group takes its
  // working planes from the cache.
  const orthoTiledOpts = (ctx) => ({
    ...ctx.settings,
    blockSize: ctx.memory.blockSize,
    normalBlock: ctx.memory.normalBlock,
    cacheBytes: ctx.memory.cacheBytes,
    photoMost: ctx.memory.photoMost,
    photoBytes: ctx.memory.photoBytes,
    photoExpected: (mi, need) => photoCutBytes(ctx, mi, need),
    mapsResident: !ctx.streamed,
    photoPrefetch: ctx.memory.photoPrefetch,
    groupBlocks: ctx.settings.groupBlocks ?? 'auto',
    groupMost: ctx.memory.scratch ? kernelGroupMost(ctx.memory.blockBytes, ctx.memory.scratch) : undefined,
    blockBytes: ctx.memory.blockBytes,
    entryBytes: ctx.maps.reduce((n, m) => Math.max(n, ctx.mapBytes(m)), 0),
    // Each photo's EXIF exposure, which the colour balance centres its gains on.
    exposures: Object.fromEntries([...ctx.photoOf].map(([uuid, p]) => [uuid, p.exposure ?? null])),
    entrySizes: ctx.maps.map(ctx.mapBytes),
  })
  // What is kept of map mi's photo for what the blocks read of it (null: all of it).
  function photoCutBytes(ctx, mi, need) {
    const m = ctx.maps[mi]
    const { bytes, perMapPx } = photoSize(ctx.photoOf.get(m.uuid), m, ctx.pxPerCell(m))
    return Math.min(bytes, cutBytesExpected(need, m, perMapPx))
  }

  // The GeoTIFF the blocks are written into.
  const orthoBuilder = (ctx) => {
    const tags = crsTagInfo({ crs: ctx.frame.crs, unit: ctx.frame.unit })
    return createCogBuilder(
      {
        width: ctx.width,
        height: ctx.height,
        tileSize: ORTHO_TILE,
        ArrayType: Uint8ClampedArray,
        samples: [0, 1, 2, 3].map(() => ({ bits: 8, format: 1 })),
        photometric: 2,
        extraSamples: [2], // RGB + unassociated alpha (transparent = no colour)
        predictor: 2, // horizontal differences: the colours compress better
        pixelScale: [ctx.geom.gsd, ctx.geom.gsd, 0],
        tiepoint: [0, 0, 0, ctx.geom.originX, ctx.geom.originY, 0],
        geoKeys: geoKeysForEpsg(tags.code, tags.geographic),
      },
      { blockSize: ctx.blockSize, compress: deflateTile, previewMaxDim: PREVIEW_MAX },
    )
  }
  // `index`: the run's source index (core/products/orthoSourceIndex.js), which keeps the
  // block's labels at its coarse scale before the seams may be painted over them.
  const addOrthoBlock = async ({ settings, width, blockSize }, builder, b, index) => {
    const block = (b.row0 / blockSize) * Math.ceil(width / blockSize) + b.col0 / blockSize
    index?.add(b)
    // `debugSeams` (bench only, not in the dialog): paint the seams magenta, so
    // side-by-sides show where each variant put them.
    if (settings.debugSeams && b.labels) paintSeams(b.rgba, b.labels, b.width, b.height)
    await open.during({ kind: 'writeBlock', block }, () =>
      builder.addBlock({ col0: b.col0, row0: b.row0, width: b.width, height: b.height, data: b.rgba }),
    )
  }

  // The finished ortho: the GeoTIFF, its preview, the run's log lines and the record.
  // `res` is orthorectifyTiled's result (or the shares' merged), `decode` the colour
  // pass's photo loader figures ({ decoded, scaleSum, fellBack }), `statsDecode` the
  // survey's.
  async function orthoSummary(ctx, builder, res, { decode, statsDecode, t0, workers = 1, index = null }, emit) {
    const { settings, maps, width, height, label, unit, photoOf } = ctx
    // Which photo coloured each cell, coarse: the seamlines' export reads it.
    const source = index?.finish() ?? null
    emit('progress', [1, 1, msg('progress.label.writingGeotiff'), 0.96, 'write'])
    const { parts, preview } = await open.during({ kind: 'finish' }, () => builder.finish())
    const cog = new Blob(parts, { type: 'image/tiff' })
    const previewBlob = await open.during({ kind: 'preview' }, () =>
      rasterToPng(new ImageData(preview.data, preview.width, preview.height), preview.width, preview.height),
    )

    const { covered, sampled, filled, surfaceCells, stats } = res
    const blocksX = Math.ceil(width / ctx.blockSize),
      blocksY = Math.ceil(height / ctx.blockSize)
    emit('log', [
      `Orthophoto: ${pluralize(res.blocks, 'block')} of ${ctx.blockSize}² (${blocksX}×${blocksY}), ${pluralize(res.visits, 'map visit')} ` +
        `after culling (of ${res.blocks * maps.length})${workers > 1 ? `, on ${workers} workers` : ''}`,
      'info',
      'Products',
    ])
    if (decode) {
      const meanScale = decode.decoded ? decode.scaleSum / decode.decoded : 0
      const { photos } = res
      const fellBack = decode.fellBack + (photos?.fellBack ?? 0)
      const photosUsed = res.colourMaps.filter((mi) => photoOf.has(maps[mi].uuid)).length
      emit('log', [
        `Orthophoto: colour from the source photos: ${pluralize(decode.decoded, 'photo decode')} for ` +
          `${pluralize(photosUsed, 'photo')} used (at least ${photosUsed} needed), at ` +
          `${(100 * meanScale).toFixed(0)}% of native on average (≈ 2 photo px per ortho cell, at most native)` +
          `${fellBack ? `, ${fellBack} from depth-map colour (photo unavailable)` : ''}` +
          (photos?.spilled
            ? `; ${photos.spilled} kept in temporary files (${formatBytes(photos.spilledBytes)}, ${pluralize(photos.spillReads, 'read')})`
            : '') +
          (photos?.peakBytes ? `; at most ${formatBytes(photos.peakBytes)} of photos in memory` : ''),
        photos?.again ? 'warn' : 'info',
        'Products',
      ])
    }
    const surveyReads = res.surveyReads
    emit('log', [
      `Orthophoto: ${pluralize(res.mapLoads + (surveyReads?.maps ?? 0), 'depth map read')} (at least ${maps.length} needed): ` +
        `${surveyReads ? `${surveyReads.maps} for the survey, ` : ''}${res.mapLoads} for the blocks, ${pluralize(res.cacheHits, 'cache hit')}` +
        `; own colour of ${pluralize((surveyReads?.colours ?? 0) + res.rgbLoads, 'map')} read` +
        `${statsDecode?.decoded ? `; ${pluralize(statsDecode.decoded, 'coarse photo decode')} for the survey` : ''}`,
      'info',
      'Products',
    ])
    if (res.cacheShrinks) {
      emit('log', [
        `Orthophoto: the browser refused memory for a photo ${pluralize(res.cacheShrinks, 'time')}; each time the ` +
          `depth-map cache gave up a quarter (to ${formatBytes(res.cacheLimit)} in the end) and the photo was tried again. A lower memory ` +
          'budget (Settings ▸ Compute) starts the run there',
        'warn',
        'Products',
      ])
    }
    if (res.grouping?.predicted && Object.keys(res.grouping.predicted).length) {
      emit('log', [
        `Orthophoto: group sizes, predicted depth map reads — ${Object.entries(res.grouping.predicted)
          .map(([g, c]) => `${g}: ${Math.round(c)}`)
          .join(', ')}; chose ${res.grouping.size}`,
        'debug',
        'Products',
      ])
    }
    if (res.grouping?.size > 1) {
      const p = res.grouping.predicted ?? {}
      emit('log', [
        `Orthophoto: blocks in ${pluralize(res.grouping.groups, 'group')} of up to ${res.grouping.size}, each pass reading a map ` +
          `once for the whole group; ${Math.round(p[res.grouping.size] ?? 0)} map reads predicted against ` +
          `${Math.round(p[1] ?? 0)} block by block`,
        'info',
        'Products',
      ])
    }
    const cells = width * height
    emit('log', [
      `Orthophoto: ${width}×${height}, ${covered}/${cells} cells coloured ` +
        `(${((100 * covered) / cells).toFixed(0)}%) from ${pluralize(maps.length, 'view')} over the ` +
        `${label} surface (${surfaceCells}/${cells} cells had a height) ` +
        `— ${sampled} sampled + ${filled} interpolated; GeoTIFF ${formatBytes(cog.size)} ` +
        `in ${((performance.now() - t0) / 1000).toFixed(1)}s${workers > 1 ? ` on ${workers} workers` : ''}`,
      'info',
      'Products',
    ])
    // The ortho's quality figures travel with it (its run record): sharpness, and
    // with a source label per cell, how visible the seams between images are.
    if (res.mosaic) {
      const { seamline, seamBlend, seamCells, smoothPasses, levels, seamCut, balance } = res.mosaic
      const seams =
        seamBlend === 'multiband'
          ? `blended in ${levels} frequency bands (multiband; the coarsest fades over ~±${3 << levels} cells)`
          : seamCells
            ? `feathered over ${pluralize(seamCells, 'cell')} (${settings.seamWidth}% of the short side${seamCells === MAX_SEAM_CELLS ? ', capped' : ''})`
            : 'hard (no feathering)'
      const where =
        seamline === 'graphcut'
          ? 'seamlines by graph cut (colour difference + nadir cost)'
          : `each cell from its most nadir view (finest foreshortened footprint), labels smoothed by ${pluralize(smoothPasses, 'majority pass', 'majority passes')}`
      emit('log', [`Orthophoto: mosaic — ${where}; seams ${seams}`, 'info', 'Products'])
      if (seamCut) {
        const pct = (v) => (100 * v).toFixed(1)
        emit('log', [
          `Orthophoto: graph cut on a ${seamCut.width}×${seamCut.height} grid (every ${pluralize(seamCut.factor, 'cell')}), ` +
            `${pluralize(seamCut.cycles, 'expansion cycle')}, ${pluralize(seamCut.accepted, 'accepted move')}; ${pct(seamCut.changedCells / Math.max(1, seamCut.labelled))}% ` +
            `of the cells moved off their most nadir view; energy ${seamCut.energy.toLocaleString('en')} (nearest-nadir ${seamCut.energyNadir.toLocaleString('en')}, ` +
            `−${pct(1 - seamCut.energy / Math.max(1, seamCut.energyNadir))}%)` +
            (res.seamCutMs
              ? `; survey ${((res.seamCutMs.read + res.seamCutMs.sample) / 1000).toFixed(1)} s (photo reads ${(res.seamCutMs.read / 1000).toFixed(1)} s), cut ${(res.seamCutMs.solve / 1000).toFixed(1)} s`
              : ''),
          'info',
          'Products',
        ])
      }
      if (balance) {
        const f = (v) => (v == null ? '—' : v.toFixed(3))
        const surveyDecode =
          (statsDecode?.decoded
            ? `; photos decoded at ${((100 * statsDecode.scaleSum) / statsDecode.decoded).toFixed(0)}% of native for the fit${seamCut ? ' and the seams' : ''}`
            : '') +
          (res.surveyFromMapRgb
            ? `; ${res.surveyFromMapRgb} of ${maps.length} images sampled from their depth maps' own colour (as fine as the survey needs, no decode)`
            : '')
        emit('log', [
          `Orthophoto: colour balance — gains for ${balance.images} of ${pluralize(maps.length, 'image')} from ` +
            `${pluralize(balance.pairs, 'overlapping pair')} over ${balance.latticeCells.toLocaleString('en')} lattice cells (every ` +
            `${ordinal(balance.latticeStep)}; ${balance.clippedObservations.toLocaleString('en')} ${nounFor(balance.clippedObservations, 'clipped sample')} left out); gain min ${f(balance.min)} / median ${f(balance.median)} / max ${f(balance.max)}` +
            (balance.exifPhotos
              ? `, centred on ${pluralize(balance.exifPhotos, 'photo')}' EXIF exposure` +
                (balance.exifSpread > 1.05 ? ` (it varies ${balance.exifSpread.toFixed(1)}× over the block)` : '')
              : '') +
            (balance.levelWidth
              ? `; each spot keeps about the exposure of its own photo, smoothed over about ${f(balance.levelWidth)} ${unit}`
              : '') +
            (balance.highlightTop > 1
              ? `; highlights above sRGB 200 are compressed, the matched exposures reaching ${f(balance.highlightTop)}× white`
              : '') +
            (balance.clamped
              ? `, ${pluralize(balance.clamped, 'channel gain')} held at 2 stops from ${balance.exifPhotos ? 'what the exposure implies' : '1'}`
              : '') +
            surveyDecode,
          balance.clamped ? 'warn' : 'info',
          'Products',
        ])
        if (res.gains) {
          const name = (m) => photoOf.get(m.uuid)?.name ?? m.uuid
          const list = maps.map(
            (m, i) => `${name(m)} ${[0, 1, 2].map((c) => res.gains[3 * i + c].toFixed(3)).join('/')}`,
          )
          emit('log', [`Orthophoto: gains per image (R/G/B): ${list.join(', ')}`, 'debug', 'Products'])
        }
      }
    }
    if (res.timings)
      emit('log', [
        `Orthophoto: time (s)${workers > 1 ? ', summed over the workers' : ''} — ${Object.entries(res.timings)
          .map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}`)
          .join(', ')}`,
        'debug',
        'Products',
      ])
    emit('log', [`Orthophoto: ${describeOrthoStats(stats)}`, 'info', 'Products'])
    emit('progress', [1, 1, msg('progress.label.done')])

    // The geotransform travels WITH the ortho: its grid no longer has to be the
    // DEM's, so the exporters/viewer must read it here, not off the DEM. Its frame is
    // the SURFACE's frame, whatever the GSD (a resampled grid used to drop it).
    return {
      width,
      height,
      covered,
      sampled,
      filled,
      previewBlob,
      cog,
      tileSize: ORTHO_TILE,
      gsd: ctx.geom.gsd,
      originX: ctx.geom.originX,
      originY: ctx.geom.originY,
      surface: label,
      surfaceCells,
      frame: ctx.built.grid.frame,
      crs: ctx.frame.crs,
      unit: ctx.frame.unit,
      stats,
      // How the pixels were chosen: the blend, and for a mosaic its seam band and gains.
      blend: settings.blend ?? 'best',
      mosaic: res.mosaic ?? null,
      // The labels are the maps' indices: `uuids` names each one's photo.
      sourceIndex: source
        ? { width: source.width, height: source.height, scale: source.scale, uuids: maps.map((m) => m.uuid) }
        : null,
      sourceLabels: source?.labels ?? null,
    }
  }

  // The log's progress lines for an ortho's blocks and map visits (one pace).
  // `from`: the bar's share already taken (a mesh surface rasterised first); the
  // photos fill the bar from there to 95 %, the GeoTIFF the rest.
  function orthoProgress(emit, from = 0) {
    let blockProgress = null,
      groupLabel = '',
      groupLog = ''
    const pacer = createLogPacer()
    const heartbeat = createStepProgress({ prefix: 'Orthophoto: ', unit: 'map visit', pacer })
    const surveyBeat = createStepProgress({ prefix: 'Orthophoto: ', unit: 'map visit', pacer })
    const label = () =>
      groupLabel
        ? msg('progress.label.orthorectifyingAt', { at: groupLabel })
        : blockProgress
          ? msg('progress.label.orthorectifyingAt', { at: blockProgress.label() })
          : msg('progress.label.orthorectifying')
    return {
      // Grouped (P6), no block finishes until its whole group has: the label names the group.
      group(gi, n, size) {
        groupLabel = size > 1 ? msg('progress.label.group', { i: gi + 1, n, size }) : ''
        // The log stays English: the group named in plain text, not the label's message.
        groupLog = size > 1 ? `group ${gi + 1} of ${n}` : ''
      },
      progress(done, total, survey = null) {
        emit('progress', [done, total, label(), from + ((0.95 - from) * done) / total, 'orthorectify'])
        // A group of blocks finishes only when all of them have: the visits say it is moving.
        // The survey's line counts its own views, whose visits cost more than a block's.
        const line = survey
          ? surveyBeat.step(done, survey, 'survey')
          : heartbeat.step(done, total, groupLog || (blockProgress ? '' : 'survey'))
        if (line) emit('log', [line, 'info', 'Products'])
      },
      blocksStart(count) {
        // Groups finish their blocks in bursts: the map visits give the time left.
        blockProgress = createBlockProgress(count, { prefix: 'Orthophoto: ', pacer, eta: false })
      },
      blockDone() {
        const line = blockProgress?.finished()
        if (line) emit('log', [line, 'info', 'Products'])
      },
    }
  }

  // The kernel for a run's tiled passes, or null: then they run in JavaScript, with the
  // same result.
  async function openKernel(ctx) {
    if (!loadKernel || !(ctx.memory.scratch > 0)) return null
    const kernel = await loadKernel()
    if (!kernel) ctx.warn('the WebAssembly kernels could not be loaded; computing in JavaScript')
    return kernel
  }

  // Why a run with a kernel computed in JavaScript, and how loudly to say so: the picture is
  // the same, only slower, and the last causes should not happen.
  const HANDED_BACK = {
    'lens': ['info', 'a lens the kernels do not have (fisheye, refraction, a film transform that is not affine)'],
    'frame': ['info', 'a block whose frame needs the exact transform'],
    'colour': ['info', 'a photo that cannot be read, so that its depth map gives the colour'],
    'whole photo': ['info', 'a photo read whole'],
    'size': ['warn', 'a photo cut or a depth map larger than the run planned'],
    'memory': ['warn', 'no memory in the module for the window buffers'],
    'arrays': ['warn', 'window buffers outside the module'],
  }
  function logFallbacks({ kernelFallbacks = {} }, emit) {
    for (const [cause, times] of Object.entries(kernelFallbacks)) {
      const [level, why] = HANDED_BACK[cause]
      emit('log', [`Orthophoto: computing in JavaScript for ${why} (${times}×)`, level, 'Products'])
    }
  }

  async function generateOrtho([input], { emit }) {
    const ctx = await orthoSetup(input, emit)
    reserve(emit, ctx.memory, 0)
    const t0 = performance.now()
    const builder = orthoBuilder(ctx)
    const index = createSourceIndex(ctx.width, ctx.height)
    const from = ctx.built.label === 'mesh' ? ORTHO_SURFACE_SHARE : 0
    emit('progress', [0, 1, msg('progress.label.orthorectifying'), from, 'orthorectify'])
    const prog = orthoProgress(emit, from)
    const res = await orthorectifyTiled(
      ctx.built.grid,
      ctx.geom,
      ctx.maps,
      ctx.loadMap,
      ctx.frame.toSfm,
      orthoTiledOpts(ctx),
      {
        kernel: await openKernel(ctx),
        loadImage: ctx.loadImage,
        loadStatsImage: ctx.loadStatsImage,
        spill: ctx.spill,
        warn: ctx.warn,
        onLabels: (bytes, groupBlocks) => {
          const before = ctx.memory
          ctx.memory = fitOrthoLabels(before, bytes, groupBlocks)
          const changed = describeLabelFit(before, ctx.memory)
          if (changed) emit('log', [`Orthophoto: ${changed}`, 'info', 'Products'])
          return ctx.memory
        },
        onPhotos: (bytes) => {
          reserve(emit, ctx.memory, bytes)
          return checkStorage(orthoFilesBytes(ctx.memory, bytes), open.during)
        },
        onProgress: (d, t, survey) => prog.progress(d, t, survey),
        onGroup: (gi, n, size) => prog.group(gi, n, size),
        onBlocksStart: (count) => prog.blocksStart(count),
        onBlock: async (b) => {
          await addOrthoBlock(ctx, builder, b, index)
          prog.blockDone()
        },
      },
    )
    logFallbacks(res, emit)
    const result = await orthoSummary(
      ctx,
      builder,
      res,
      { decode: ctx.loadImage, statsDecode: ctx.loadStatsImage, t0, index },
      emit,
    )
    return { result }
  }

  // The planning worker's run: its setup, its GeoTIFF writer and when it started.
  let orthoSession = null

  // A split ortho's first step, on the worker that then writes the GeoTIFF: the memory
  // plan, the survey (gains, seams) and the group size, and the groups dealt out in
  // contiguous runs of about equal work (map visits), one for each worker of the plan.
  // input as generateOrtho's, settings.orthoShares the most workers wanted.
  // → { plan (for orthoLabels and orthoShare), shares: [[group index…]…], width, height }
  async function orthoPlan([input], { emit }) {
    const ctx = await orthoSetup(input, emit, { split: Math.max(1, input.settings?.orthoShares ?? 1) })
    reserve(emit, ctx.memory, 0)
    const t0 = performance.now()
    emit('progress', [0, 1, msg('progress.label.orthorectifying')])
    const prog = orthoProgress(emit)
    const { plan } = await orthorectifyTiled(
      ctx.built.grid,
      ctx.geom,
      ctx.maps,
      ctx.loadMap,
      ctx.frame.toSfm,
      { ...orthoTiledOpts(ctx), planOnly: true },
      {
        loadImage: ctx.loadImage,
        loadStatsImage: ctx.loadStatsImage,
        onProgress: (d, t, survey) => prog.progress(d, t, survey),
      },
    )
    orthoSession = {
      ctx,
      builder: orthoBuilder(ctx),
      index: createSourceIndex(ctx.width, ctx.height),
      t0,
      surveyReads: plan.surveyReads,
    }
    const shares = dealGroupRuns(
      plan.groupMaps.map((maps) => maps.length),
      ctx.memory.workers,
    )
    emit('log', [
      `Orthophoto: ${pluralize(plan.groups, 'group')} of up to ${pluralize(plan.groupBlocks, 'block')} dealt to ` +
        `${pluralize(shares.length, 'worker')}, ${formatBytes(ctx.memory.cacheBytes)} for the depth maps of each`,
      'info',
      'Products',
    ])
    return {
      result: {
        // (fewer groups than workers: as many shares as groups)
        plan: {
          ...plan,
          memory: ctx.memory,
          // The surface for all the workers to read, where they can: else each makes its own.
          built: canShare() ? ctx.built.grid : null,
          // What is kept of each photo when nothing says which part is read (bytes), and per
          // depth-map pixel along a side (photo px).
          photoSizes: ctx.maps.map((m) => {
            const { bytes, perMapPx } = photoSize(ctx.photoOf.get(m.uuid), m, ctx.pxPerCell(m))
            return { bytes, perMapPx }
          }),
        },
        shares,
        width: ctx.width,
        height: ctx.height,
      },
    }
  }

  const sharedRunOpts = (ctx, plan, groupIndices, claims) => ({
    ...orthoTiledOpts(ctx),
    survey: plan.survey,
    heights: plan.heights,
    groupBlocks: plan.groupBlocks,
    groupIndices,
    claims,
  })
  const orthoOpenWork = async () => ({ result: open.list() })
  async function shareSetup(input, plan, emit) {
    const surface = plan.built ? { ...input.surface, built: plan.built } : input.surface
    return orthoSetup({ ...input, surface }, emit, { plan })
  }

  // One worker's share of a split mosaic's labels: its groups (`claims` as for orthoShare).
  // → { labels: [{ block, runs, users }], needs, … counts } (core/products/ortho.js).
  async function orthoLabels([input, plan, groupIndices, claims = null], { emit }) {
    const ctx = await shareSetup(input, plan, emit)
    const res = await orthorectifyTiled(
      ctx.built.grid,
      ctx.geom,
      ctx.maps,
      ctx.loadMap,
      ctx.frame.toSfm,
      { ...sharedRunOpts(ctx, plan, groupIndices, claims), stage: 'labels' },
      { kernel: await openKernel(ctx), loadImage: ctx.loadImage, onProgress: (d, t) => emit('progress', [d, t]) },
    )
    logFallbacks(res, emit)
    // Every worker reads the labels: in shared memory they are there once.
    if (canShare()) {
      const all = new Uint32Array(new SharedArrayBuffer(4 * res.labels.reduce((n, l) => n + l.runs.length, 0)))
      let at = 0
      for (const l of res.labels) {
        all.set(l.runs, at)
        l.runs = all.subarray(at, (at += l.runs.length))
      }
    }
    return { result: res }
  }

  // What the page answers a running share (orthoReply), by the share's token.
  const shareReplies = new Map() // token → { written, wake, asks: Map(id → resolve) }
  // The memory of the run's photos, for all the shares this worker takes of it: it goes with a
  // share that fails, else with the worker, which the page ends after the run.
  let store = null

  // One worker's share of a split ortho: its groups, the plan's survey; each finished block
  // goes out as a 'block' event (its arrays transferred), at most
  // RASTER_TUNING.orthoBlocksWaiting of them not yet written. → the run's counts, its stats
  // state (to merge) and its photo loaders' figures.
  // `claims`: the run's claim table (shared memory, one slot per group), when the page
  // can share memory: a group of this list that another worker claimed first is skipped.
  // `mosaic`: { labels, users, needs } of all the workers' orthoLabels, or null.
  // The photos are the run's: the page keeps the broker (core/products/orthoPhotos.js), and
  // this side asks it with 'photo' events, answered by orthoReply. `filesBytes`: what the
  // run's temporary files take, about. `links`: in the first share of a worker, its ports to
  // the others (linkWorkers), over which the memory of the photos goes.
  // The share ends once its last block is written, or a worker that then takes another one
  // would have more blocks waiting than that.
  async function orthoShare(
    [input, plan, groupIndices, { claims = null, mosaic = null, token, filesBytes = 0, links = null }],
    { emit },
  ) {
    const ctx = await shareSetup(input, plan, emit)
    const replies = { written: 0, wake: null, asks: new Map() }
    shareReplies.set(token, replies)
    if (links)
      store = createChunkStore({
        ports: links,
        alloc: sharedBytes,
        waits: (photo, from, work) => open.during({ kind: 'cut', photo, from }, work),
      })
    let sent = 0,
      askId = 0
    const question = (what, mi, bytes) =>
      open.during(
        { kind: what === 'ask' ? 'photo' : 'room', photo: mi },
        () =>
          new Promise((resolve) => {
            replies.asks.set(askId, resolve)
            emit('photo', [what, mi, askId++, bytes])
          }),
      )
    // Until at most `waiting` of the blocks sent are not written.
    const caughtUp = async (waiting) => {
      if (sent - replies.written <= waiting) return
      await open.during({ kind: 'writer', blocks: () => [sent, replies.written] }, async () => {
        while (sent - replies.written > waiting) await new Promise((resolve) => (replies.wake = resolve))
      })
    }
    const broker = {
      ask: (mi) => question('ask', mi),
      place: (mi, bytes) => question('place', mi, bytes),
      put: (mi, value, placed) => emit('photo', ['put', mi, value, placed]),
      giveUp: (mi) => emit('photo', ['giveUp', mi]),
      used: (list) => emit('photo', ['used', list]),
    }
    const photos = createPhotoClient({
      broker,
      decode: ctx.loadImage ?? (async () => null),
      needs: mosaic ? createNeeds(ctx.maps).merge(mosaic.needs) : null,
      mapOf: ctx.loadImage?.mapOf,
      store: store ?? undefined,
      spill: ctx.spill,
      filesBytes,
      warn: ctx.warn,
    })
    try {
      const res = await orthorectifyTiled(
        ctx.built.grid,
        ctx.geom,
        ctx.maps,
        ctx.loadMap,
        ctx.frame.toSfm,
        {
          ...sharedRunOpts(ctx, plan, groupIndices, claims),
          stage: 'colour',
          labels: mosaic?.labels,
          users: mosaic?.users,
        },
        {
          kernel: await openKernel(ctx),
          photos,
          onProgress: (d, t) => emit('progress', [d, t]),
          onBlock: async (b) => {
            await caughtUp(RASTER_TUNING.orthoBlocksWaiting - 1)
            sent++
            emit('block', [b], [b.rgba.buffer, ...(b.labels ? [b.labels.buffer] : [])])
          },
        },
      )
      await caughtUp(0)
      logFallbacks(res, emit)
      const { stats: _s, ...rest } = res
      const fig = (l) => (l ? { decoded: l.decoded, scaleSum: l.scaleSum, fellBack: l.fellBack } : null)
      // The group size was the plan's choice, and so are its predictions.
      return {
        result: { ...rest, grouping: { ...rest.grouping, predicted: plan.predicted }, decode: fig(ctx.loadImage) },
      }
    } catch (err) {
      store?.close()
      store = null
      throw err
    } finally {
      shareReplies.delete(token)
    }
  }

  // The page to a running share: a block of it is written (`written`), or the answer to a
  // question about a photo (`ask`, the question's id): it is there, or is its to decode, or
  // where it goes in the memory.
  async function orthoReply([token, { ask = null, answer = null, written = false }]) {
    const r = shareReplies.get(token)
    if (!r) return { result: false }
    if (written) {
      r.written++
      r.wake?.()
    }
    if (ask != null) {
      r.asks.get(ask)?.(answer)
      r.asks.delete(ask)
    }
    return { result: true }
  }

  // A block of a split ortho, into the planning worker's GeoTIFF.
  async function orthoCogAdd([b]) {
    if (!orthoSession) throw new Error('orthoCogAdd: no ortho in progress on this worker')
    const { builder, ctx, index } = orthoSession
    await addOrthoBlock(ctx, builder, b, index)
    return { result: true }
  }

  // The end of a split ortho, on the planning worker: the shares' results merged
  // (counts summed, stats states merged, the timings summed), the GeoTIFF finished, the
  // log written; the same record generateOrtho returns. `run`: { labels (orthoLabels'
  // counts), colourMaps (the maps that gave colour), photosPeakBytes }.
  async function orthoFinish([parts, run], { emit }) {
    const session = orthoSession
    orthoSession = null
    if (!session) throw new Error('orthoFinish: no ortho in progress on this worker')
    const stats = createOrthoStats(
      session.ctx.width,
      session.ctx.height,
      parts.some((p) => p.labelled),
    )
    for (const p of parts) stats.merge(p.statsState)
    const all = [...parts, ...run.labels]
    const sum = (k, list = parts) => list.reduce((n, p) => n + (p[k] ?? 0), 0)
    const first = parts[0] ?? {}
    const timings = {}
    for (const p of all) for (const [k, v] of Object.entries(p.timings ?? {})) timings[k] = (timings[k] ?? 0) + v
    const res = {
      ...first,
      stats: stats.finish(),
      timings,
      covered: sum('covered'),
      sampled: sum('sampled'),
      filled: sum('filled'),
      blocks: sum('blocks'),
      visits: sum('visits'),
      mapLoads: sum('mapLoads', all),
      rgbLoads: sum('rgbLoads'),
      photoLoads: sum('photoLoads'),
      colourMaps: run.colourMaps,
      photos: {
        peakBytes: run.photosPeakBytes,
        ...Object.fromEntries(
          ['again', 'spilled', 'spilledBytes', 'spillReads', 'fellBack'].map((k) => [
            k,
            sum(
              k,
              parts.map((p) => p.photos ?? {}),
            ),
          ]),
        ),
      },
      surveyReads: session.surveyReads,
      cacheHits: sum('cacheHits', all),
      cacheShrinks: sum('cacheShrinks'),
      grouping: { ...first.grouping, groups: sum('groups') },
    }
    const decode = { decoded: 0, scaleSum: 0, fellBack: 0 }
    for (const p of parts) for (const k of Object.keys(decode)) decode[k] += p.decode?.[k] ?? 0
    const result = await orthoSummary(
      session.ctx,
      session.builder,
      res,
      {
        decode,
        statsDecode: session.ctx.loadStatsImage,
        t0: session.t0,
        index: session.index,
        workers: new Set(parts.map((p, i) => p.worker ?? i)).size,
      },
      emit,
    )
    return { result }
  }

  return {
    generateOrtho,
    orthoPlan,
    orthoLabels,
    orthoShare,
    orthoReply,
    orthoOpenWork,
    orthoCogAdd,
    orthoFinish,
  }
}
