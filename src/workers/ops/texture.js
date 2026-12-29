import {
  textureBegin,
  textureLayout,
  textureFinish,
  gainObservations,
  gainSampleView,
} from '../../core/products/texture/texture.js'
import {
  FALLBACK_K,
  faceCandidatesPart,
  localCamera,
  mergeCandidateParts,
  meshGeometry,
  projectVertices,
  rasterizeDepth,
  viewGrid,
} from '../../core/products/texture/visibility.js'
import { timeUnit } from '../../core/rateProbe.js'
import { bakeViews, pieceBlocks, pasteBlocks } from '../../core/products/texture/bake.js'
import { makeSampleMap } from '../../core/sfm/displayFrame.js'
import { fisheyeCanvas, sampleRgbaBilinear } from '../../core/products/undistort.js'
import { hasDistortion } from '../../core/sfm/distortion.js'
import { fromScaledPx } from '../../core/sfm/geometry.js'
import { buildMaskLookup } from '../../utils/maskCanvas.js'
import { TEXTURE_TUNING } from '../../core/tuning.js'
import { TEXTURE_DEFAULTS } from '../../core/defaults.user.js'
import { formatBytes } from '../../core/formatBytes.js'
import { createTextureDepthGpu, compareDepth } from '../gpu/textureDepthGpu.js'
import { takeGpuTimes, takeGpuTimesNow } from '../gpu/gpuTiming.js'
import { lossDetailSoon } from '../gpu/device.js'
import { memoryNotice, memoryRefusal } from '../../core/memLedger.js'
import { msg, userError } from '../../core/i18n/msg.js'

// GPU vs CPU depth on the first view the mesh covers enough of to judge
// (TEXTURE_TUNING says how it is judged).
const { gpuAgreeMin: GPU_AGREE_MIN, gpuCheckCoverage: GPU_CHECK_COVERAGE } = TEXTURE_TUNING

// Mesh texture ops (plan-texture T2). The core (core/products/texture/) is pure; this
// worker side supplies what needs the browser: each photo decoded at the scale the
// texels need (`rasterize`, injected), the pinhole → photo map of its lens and film
// frame, the usable-pixel LUT of each view's z-buffer grid (on the photo, not masked),
// and the JPEG encoding of the finished pages.
//
// A run is split over the pool (stores/reconstruction/meshTexture.js): one worker holds
// the run (textureBegin, textureLayout, textureBakeAdd, textureFinish, in a session),
// while the visibility (textureVisibility) and the bake (textureBake) go to every worker
// in shares of the views. Each per-view step is independent, and both are mostly photo
// work (decodes, lens maps), so the shares run side by side. The visibility of a share
// comes back in the parts it was given, which are the same for every number of workers.
//
// views: [{ uuid, name, url, R, t, K, width, height, dist, selfCal, fiducial, rs, refraction, mask, exposure, weight? }]
//   K — the camera's full-resolution pinhole K; width/height — the photo in scan pixels
//   (a film scan's pinhole frame is its canonical frame, fiducial.frame).
export function makeTextureOps({ rasterize } = {}) {
  // runId → the run between its steps, on the worker that began it.
  const sessions = new Map()
  // runId → this worker's share of the visibility between its measurement and its run.
  const measured = new Map()
  // The run, its log and progress now going to this request's `emit`.
  const sessionOf = (runId, emit) => {
    const r = sessions.get(runId)
    if (!r) throw new Error(RUN_LOST)
    if (emit) bindRun(r, emit)
    return r
  }

  // { runId, mesh, views, settings } → { pos, idx, maxPages, shares, bakeShares, engine }: the run begun
  // (an open mesh welded), the mesh the shares work on, how many shares the memory budget
  // gives room for in the visibility and in the bake (at most settings.shares), and which
  // build of the workers this is.
  // `settings.parts`: the parts the visibility of the views is cut into.
  async function textureBeginOp([input], { emit }) {
    const { runId, mesh, views, settings = {} } = input
    const log = (m, level = 'info') => emit('log', [m, level, 'Products'])
    const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : 0
    let maxPages = settings.maxPages ?? TEXTURE_DEFAULTS.maxPages
    // The default is for a computer with the memory; a cap the user set stays.
    const working = settings.ramBudgetBytes > 0 ? settings.ramBudgetBytes : budget
    const { smallBudgetBytes, smallBudgetPages } = TEXTURE_TUNING
    if (working > 0 && working <= smallBudgetBytes && maxPages === TEXTURE_DEFAULTS.maxPages) {
      maxPages = smallBudgetPages
      log(
        `Texture: at most ${maxPages} atlas pages in place of ${TEXTURE_DEFAULTS.maxPages}, ` +
          `with a memory budget of ${formatBytes(working)}`,
      )
    } else log(`Texture: at most ${maxPages} atlas pages`)
    const pageSize = settings.pageSize ?? TEXTURE_DEFAULTS.pageSize
    const photo = Math.max(...views.map((v) => v.width * v.height)) * 4
    const meshBytes = mesh.pos.length * 8 * 3 + mesh.idx.length * 4 * 12
    // Memory: the pages are the big allocation (RGBA, pageSize² × 4 each), on this worker
    // next to one decoded photo and the mesh. Cap the page count to what the budget leaves.
    if (budget) {
      const fit = Math.floor((budget - photo - meshBytes) / (pageSize * pageSize * 4))
      if (fit < 1) {
        throw userError(memoryRefusal('texture', photo + meshBytes + pageSize * pageSize * 4, budget, 'texture'))
      }
      if (fit < maxPages) {
        const need = photo + meshBytes + maxPages * pageSize * pageSize * 4
        const change = msg('memory.change.texturePages', { pages: fit, asked: maxPages })
        emit('notice', [memoryNotice('texture', change, need, budget)])
        maxPages = fit
      }
    }
    const run = textureBegin(mesh, coreViewsOf(views), { ...settings, maxPages }, { onLog: log })
    bindRun(run, emit)
    run.t0 = performance.now()
    run.settings = settings
    sessions.set(runId, run)
    // Each share holds the mesh, its geometry and candidates, a z-buffer and one decoded
    // photo; the pages stay here.
    const F = run.geom.nFaces
    const K = run.o.maxCandidates
    const perShare =
      meshBytes + F * (2 + 10 * K + 48) + run.o.bufferSide ** 2 * 24 + 2 * photo + run.mesh.pos.length * 12
    const want = Math.max(1, settings.shares ?? 1)
    // Beside the shares: in the visibility the finished parts, all kept until they are merged
    // (a view puts a face in one of a part's two lists at most), in the bake the pages.
    const parts = Math.min(settings.parts ?? 1, views.length)
    const slots = Math.min(Math.ceil(views.length / parts), K + FALLBACK_K)
    const partBytes = F * (2 * 5 + slots * (2 + 4 + (run.o.photoConsistency ? 3 : 0)))
    const partsBytes = parts * partBytes,
      pageBytes = maxPages * pageSize * pageSize * 4
    const roomBeside = (bytes) => (budget ? Math.max(1, Math.min(want, Math.floor((budget - bytes) / perShare))) : want)
    const shares = roomBeside(partsBytes),
      bakeShares = roomBeside(pageBytes)
    const bytes = Math.max(
      partsBytes + shares * perShare,
      pageBytes + Math.max(photo + meshBytes, bakeShares * perShare),
    )
    emit('reserve', [{ step: 'texture', bytes }])
    const pos = run.mesh.pos.slice(),
      idx = run.mesh.idx.slice()
    // The worker's own script: its name holds a hash of the code and the WASM it loads.
    const engine = globalThis.location?.pathname ?? ''
    return { result: { pos, idx, maxPages, shares, bakeShares, perShare, engine }, transfer: [pos.buffer, idx.buffer] }
  }

  // { runId, useGpu } with { pos, idx, views, settings, viewLists }, or without
  // them for a share that was measured (textureMeasure) → { parts, gpu }: the visibility of
  // the views in each of `viewLists`, one part (faceCandidatesPart) for each. The GPU check
  // runs in every part, so what a part holds does not depend on the parts this worker got
  // with it; one that fails is told at once ('gpuCheckFailed'), and `gpu` says how the checks
  // went and how many z-buffers the GPU made, for the log. Without its GPU, or once that fails,
  // a share ends with `lost`, the cause, and no parts: the run then takes all its z-buffers
  // from the CPU. With `deviceLost` it may first take them from a new device (vramPlan.js).
  async function textureVisibilityOp([input], { emit }) {
    const share = measured.get(input.runId) ?? openShare(input)
    measured.delete(input.runId)
    share.emit = emit
    const { geom, idx, core, o, hooks, depth, viewLists } = share
    try {
      depth.use(input)
      const total = viewLists.reduce((n, list) => n + list.length, 0)
      const parts = []
      let done = 0
      for (const viewList of viewLists) {
        depth.startPart()
        parts.push(
          await faceCandidatesPart(geom, idx, core, viewList, o, {
            validLut: hooks.validLut,
            renderDepth: depth.render,
            viewImage: o.photoConsistency ? hooks.viewImage : undefined,
            onProgress: () => emit('progress', [++done, total]),
          }),
        )
      }
      const gpuTimes = await takeGpuTimes() // a measurement run's pass times, else null
      const result = { parts, gpu: depth.status(), ...(gpuTimes && { gpuTimes }) }
      return { result, transfer: parts.flatMap(partBuffers) }
    } catch (err) {
      if (!(err instanceof GpuLost)) throw err
      return { result: { parts: null, gpu: depth.status(), lost: err.message, deviceLost: err.deviceLost } }
    } finally {
      depth.free()
    }
  }

  // A share of the visibility, its mesh ready. Its log goes to the request that works on it.
  function openShare({ pos, idx, views, settings = {}, viewLists }) {
    if (!pos) throw new Error(RUN_LOST)
    takeGpuTimesNow() // passes of an earlier job are not this share's
    const share = { idx, viewLists, emit: () => {} }
    const log = (m, level = 'info') => share.emit('log', [m, level, 'Products'])
    share.o = { ...TEXTURE_TUNING, ...TEXTURE_DEFAULTS, ...settings }
    share.hooks = viewHooks(views, settings, rasterize, log)
    share.geom = meshGeometry(pos, idx)
    share.core = coreViewsOf(views)
    share.depth = depthPass(share, log, () => share.emit('gpuCheckFailed', []))
    return share
  }

  // The speed of the z-buffers on each processor, in steps that the run gives to all workers
  // at once, so that they work side by side in each: 'load' (textureVisibility's input), then
  // for each `side` ('gpu', 'cpu') 'start' ({ limitMs }) and 'run' → depthPass's times. The
  // share stays, with the z-buffers it made, for its textureVisibility; 'end' gives it up.
  async function textureMeasureOp([{ phase, runId, side, limitMs, ...input }]) {
    if (phase === 'load') measured.set(runId, openShare(input))
    if (phase === 'start') return { result: await measured.get(runId).depth.timeStart(side, limitMs) }
    if (phase === 'run') return { result: await measured.get(runId).depth.timeRun(side) }
    if (phase === 'end') {
      measured.get(runId)?.depth.free()
      measured.delete(runId)
    }
    return { result: true }
  }

  // { runId, parts } (in view order) → { layout, entries, sampling }: candidates merged,
  // views chosen, charts packed; the pages allocated here.
  async function textureLayoutOp([input], { emit }) {
    const run = sessionOf(input.runId, emit)
    const cand = mergeCandidateParts(input.parts, run.views.length, run.o)
    const { layout, entries, sampling } = textureLayout(run, cand)
    run.pages = layout.pageHeights.map((h) => new Uint8ClampedArray(layout.pageSize * h * 4))
    return { result: { layout, entries, sampling } }
  }

  // { pos, idx, views, settings, layout, entries, sampling } → { list, data, decoded,
  // failed, obs }: a share of the photos baked into its own blocks (pieceBlocks, pieces in
  // `list` order), with its colour-levelling samples.
  async function textureBakeOp([input], { emit }) {
    const { pos, idx, views, settings = {}, layout, entries, sampling } = input
    const log = (m, level = 'info') => emit('log', [m, level, 'Products'])
    const hooks = viewHooks(views, settings, rasterize, log)
    const core = coreViewsOf(views)
    const geom = sampling ? meshGeometry(pos, idx) : null
    const obs = sampling ? gainObservations() : null
    const blocks = pieceBlocks(layout, entries)
    const o = { ...TEXTURE_TUNING, ...TEXTURE_DEFAULTS, ...settings }
    const { decoded, failed } = await bakeViews(
      layout,
      entries,
      blocks.target,
      {
        loadPhoto: hooks.loadPhoto,
        onPhoto: obs
          ? (vi, photo) => gainSampleView(sampling, geom, idx, core, vi, photo, layout.scale, obs)
          : undefined,
        onProgress: (d, t) => emit('progress', [d, t]),
      },
      o.grayFallback,
    )
    const list = Int32Array.from(entries.flatMap(([, l]) => l))
    const o2 = obs?.done() ?? null
    const transfer = [blocks.data.buffer, list.buffer]
    if (o2) transfer.push(o2.pt.buffer, o2.img.buffer, o2.rgb.buffer)
    return { result: { list, data: blocks.data, decoded, failed, obs: o2 }, transfer }
  }

  // { runId, list, data } → a bake share's blocks pasted onto the pages.
  async function textureBakeAddOp([input]) {
    const run = sessionOf(input.runId)
    pasteBlocks(run.layout, run.pages, input.list, input.data)
    return { result: true }
  }

  // { runId, decoded, failed, obs } → the textured mesh: { mesh: { pos, idx, uv, col,
  // nVerts, count }, texture: { data, pages, groups }, summary }.
  async function textureFinishOp([input], { emit }) {
    const run = sessionOf(input.runId, emit)
    sessions.delete(input.runId)
    const out = textureFinish(run, run.pages, { decoded: input.decoded, failed: input.failed, obs: input.obs ?? [] })
    run.pages = null
    // Encode the pages (JPEG) into one buffer, with each page's slice.
    const quality = run.settings.jpegQuality ?? TEXTURE_TUNING.jpegQuality
    const blobs = []
    for (const p of out.pages) {
      const canvas = new OffscreenCanvas(p.width, p.height)
      canvas.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(p.data, p.width, p.height), 0, 0)
      blobs.push(await canvas.convertToBlob({ type: 'image/jpeg', quality }))
      p.data = null
    }
    const total = blobs.reduce((a, b) => a + b.size, 0)
    const data = new Uint8Array(total)
    const pages = []
    let off = 0
    for (let i = 0; i < blobs.length; i++) {
      data.set(new Uint8Array(await blobs[i].arrayBuffer()), off)
      pages.push({
        width: out.pages[i].width,
        height: out.pages[i].height,
        offset: off,
        length: blobs[i].size,
        type: 'image/jpeg',
      })
      off += blobs[i].size
    }
    emit('log', [
      `Texture: ${out.count.toLocaleString('en')} triangles, ${out.nVerts.toLocaleString('en')} vertices, ` +
        `${pages.length} page${pages.length === 1 ? '' : 's'} (${(total / 1e6).toFixed(1)} MB JPEG) ` +
        `in ${((performance.now() - run.t0) / 1000).toFixed(1)} s`,
      'info',
      'Products',
    ])
    const result = {
      mesh: { pos: out.pos, idx: out.idx, uv: out.uv, col: out.col, nVerts: out.nVerts, count: out.count },
      texture: { data, pages, groups: out.groups },
      summary: out.summary,
    }
    const transfer = [out.pos.buffer, out.idx.buffer, out.uv.buffer, data.buffer]
    if (out.col) transfer.push(out.col.buffer)
    return { result, transfer }
  }

  // A run that failed or was given up: its session freed.
  async function textureAbortOp([runId]) {
    sessions.delete(runId)
    return { result: true }
  }

  return {
    textureBegin: textureBeginOp,
    textureVisibility: textureVisibilityOp,
    textureMeasure: textureMeasureOp,
    textureLayout: textureLayoutOp,
    textureBake: textureBakeOp,
    textureBakeAdd: textureBakeAddOp,
    textureFinish: textureFinishOp,
    textureAbort: textureAbortOp,
  }
}

const RUN_LOST = 'Texture: the run was lost (the worker restarted); run it again'

// A share whose GPU is missing or failed: what was made on it and what would be made on the
// CPU do not mix, or the result would follow from which worker it was.
class GpuLost extends Error {}

// How far in front of a camera the GPU pass clips: a hair of the mesh's size.
function nearOf(geom) {
  let ext = 0
  for (let i = 0; i < geom.P.length; i++) ext = Math.max(ext, Math.abs(geom.P[i]))
  return Math.max(1e-9, ext * 1e-7)
}

// The z-buffers of a share of the views, on the GPU or the CPU. use({ useGpu }) says where
// they come from. The GPU's are checked against the CPU's on the first view of each part that
// covers enough to judge (workers/gpu/README ▸ Invariants); `onCheckFailed` hears of one that
// fails. The GPU's mesh stays loaded between the parts.
//
// Before use(), the two can be timed on the first views of the share, together with the
// other workers: timeStart(side, limitMs) makes everything ready and the first view, which
// builds the GPU's pipelines and compiles the CPU's code, each timeRun(side) the view after.
// Both → timeUnit's result, under one time limit from the start of timeStart: a device that
// takes long to come has used up its time like one that takes long to draw. The run takes the
// z-buffers that this made, so the measuring adds only those of the processor that is not
// chosen. (They are the memory that the photo images take later: nothing else of a view is
// there yet.)
function depthPass({ geom, idx, core, o, viewLists }, log, onCheckFailed) {
  let useGpu = false
  let gpu = null,
    state = 'off',
    gpuLeft = false, // a part went on without it
    agreed = null,
    buffers = 0

  async function draw(cam, grid) {
    if (!gpu) {
      let why = 'WebGPU unavailable'
      gpu = await createTextureDepthGpu(geom.P, idx, { onNull: (reason) => (why = reason) })
      if (!gpu) throw new Error(why)
    }
    return gpu.render(cam, grid, nearOf(geom))
  }

  // What the timing made (view → z-buffer), and the end of all its passes: one goes on after
  // its limit.
  const made = { gpu: new Map(), cpu: new Map() }
  let timed = Promise.resolve(),
    ends = 0,
    next = 0
  const take = (side, vi) => {
    const depth = made[side].get(vi)
    made[side].delete(vi)
    return depth
  }
  const views = viewLists.flat()
  function time(side) {
    const vi = views[next++ % views.length]
    const cam = localCamera(core[vi], geom.origin),
      grid = viewGrid(core[vi], o.bufferSide)
    // (both processors' runs project the vertices, so it is not part of the time)
    const proj = side === 'cpu' ? projectVertices(geom.P, cam, grid) : null
    const make = async () => {
      const depth = proj ? rasterizeDepth(proj, idx, grid.width, grid.height) : await draw(cam, grid)
      if (!depth) throw new Error('the view is larger than the GPU takes')
      made[side].set(vi, depth)
    }
    const pass = () => {
      const one = make()
      timed = Promise.allSettled([timed, one])
      return one
    }
    return timeUnit(pass, { limitMs: ends - performance.now() })
  }

  async function render(vi, grid, cam) {
    const cpuDepth = take('cpu', vi)
    if (state === 'off') return cpuDepth ?? null
    try {
      await timed // a pass over its limit still has the device, and its z-buffer may be this one
      const depth = take('gpu', vi) ?? (await draw(cam, grid))
      if (!depth) return null
      if (state === 'check') {
        const cpu = cpuDepth ?? rasterizeDepth(projectVertices(geom.P, cam, grid), idx, grid.width, grid.height)
        const { agree, coverage } = compareDepth(depth, cpu)
        if (coverage < GPU_CHECK_COVERAGE) return cpu // too little of the mesh in view to judge
        if (agree < GPU_AGREE_MIN) {
          log(
            `Texture: the GPU pass agrees with the CPU on only ${(100 * agree).toFixed(2)} % of covered pixels; using the CPU`,
            'warn',
          )
          leaveGpu()
          onCheckFailed()
          return cpu
        }
        agreed = Math.min(agreed ?? 1, agree)
        state = 'on'
      }
      buffers++
      return depth
    } catch (err) {
      leaveGpu()
      const loss = await lossDetailSoon()
      throw Object.assign(new GpuLost((err?.message ?? String(err)) + loss), { deviceLost: !!loss })
    }
  }
  function leaveGpu() {
    gpu?.destroy()
    gpu = null
    state = 'off'
    gpuLeft = true
  }
  // Once all that the timing left running has ended: a device may still be on its way.
  const free = () =>
    timed.then(() => {
      made.gpu.clear()
      gpu?.destroy()
      gpu = null
    })

  return {
    timeStart: (side, limitMs) => {
      ends = performance.now() + limitMs
      next = 0
      return time(side)
    },
    timeRun: time,
    use: (chosen) => {
      useGpu = !!chosen.useGpu
      if (useGpu) return
      gpuLeft = true
      free()
    },
    startPart: () => {
      state = useGpu ? 'check' : 'off'
    },
    render,
    // Of all the parts: 'off' when one went on without the GPU, 'on' when the checks passed,
    // else 'check' (none judged); the lowest agreement of the checks that passed; and the
    // z-buffers taken from the GPU.
    status: () => ({ state: gpuLeft ? 'off' : agreed != null ? 'on' : state, agree: agreed, buffers }),
    free,
  }
}

// A run's log and progress through `emit` (the request now running on it).
function bindRun(run, emit) {
  run.log = (m, level = 'info') => emit('log', [m, level, 'Products'])
  run.progress = (f, stage) => emit('progress', [Math.round(f * 100), 100, STAGE_LABEL[stage] ?? stage, f])
}

const STAGE_LABEL = {
  visibility: 'Finding which photos see each face…',
  selection: 'Choosing a photo per face…',
  bake: 'Copying photo pixels into the atlas…',
  done: 'Encoding pages…',
}

// A share's sparse part's buffers, to transfer.
function partBuffers(part) {
  const out = []
  for (const sp of [part.main, part.fallback])
    if (sp) for (const a of [sp.face, sp.n, sp.view, sp.score, sp.colour]) if (a) out.push(a.buffer)
  out.push(part.seenBy.buffer)
  return out
}

// The pinhole window a face must lie in, per view: the photo, a film scan's canonical
// frame, or a fisheye's widened 60° canvas.
function coreViewsOf(views) {
  return views.map((v) => {
    const frame = v.fiducial?.frame
    const width = frame?.width ?? v.width,
      height = frame?.height ?? v.height
    const canvas = !frame && !hasDistortion(v.selfCal) ? fisheyeCanvas(v.K, v.dist, v.width, v.height) : null
    const rect = canvas ? { x0: -canvas.dx, y0: -canvas.dy, width: canvas.width, height: canvas.height } : undefined
    return { R: v.R, t: v.t, K: v.K, width, height, rect, weight: v.weight ?? 1, exposure: v.exposure ?? null }
  })
}

// What the core's per-view steps read from the browser, for `views`: the usable-pixel
// LUT, the photo in the z-buffer grid and the photo at the texel scale.
function viewHooks(views, settings, rasterize, log) {
  // A rolling-shutter photo (`rs`, RSH-4) is read on its principal row's pose too. Built
  // on first use: a share reads only its own views.
  const maps = new Map()
  const toPhotoOf = (vi) => {
    if (!maps.has(vi)) {
      const v = views[vi]
      maps.set(
        vi,
        makeSampleMap({
          K: v.K,
          dist: v.dist,
          selfCal: v.selfCal,
          fiducial: v.fiducial,
          rs: v.rs ?? null,
          refraction: v.refraction ?? null,
        }),
      )
    }
    return maps.get(vi)
  }

  // Where each z-buffer grid pixel lands on the photo (scan pixels), once per view:
  // the usable-pixel LUT and the grid-resolution photo both read it.
  let gridMapOf = { vi: -1, px: null, py: null }
  function gridMap(vi, grid) {
    if (gridMapOf.vi === vi) return gridMapOf
    const map = toPhotoOf(vi),
      W = grid.width,
      H = grid.height
    const px = new Float32Array(W * H),
      py = new Float32Array(W * H)
    for (let gy = 0; gy < H; gy++) {
      const y = grid.y0 + fromScaledPx(gy, grid.scale)
      for (let gx = 0; gx < W; gx++) {
        const x = grid.x0 + fromScaledPx(gx, grid.scale)
        const p = map ? map(x, y) : { x, y }
        px[gy * W + gx] = p.x
        py[gy * W + gx] = p.y
      }
    }
    gridMapOf = { vi, px, py }
    return gridMapOf
  }

  // The photo resampled into the z-buffer grid, for the candidates' colours (photo
  // consistency, gains): decoded at about the grid's resolution, never above native.
  async function viewImage(vi, grid) {
    const v = views[vi]
    try {
      const native = Math.max(v.width, v.height)
      const r = await rasterize(v.url, Math.min(native, Math.ceil(native * grid.scale * 1.25)))
      const [sx, sy] = Array.isArray(r.scaleXY) ? r.scaleXY : [r.scale, r.scale]
      const { px, py } = gridMap(vi, grid)
      const data = new Uint8ClampedArray(grid.width * grid.height * 4)
      for (let i = 0; i < px.length; i++) {
        // Scan pixel → decoded raster pixel (centre-aligned, geometry.js toScaledPx).
        sampleRgbaBilinear(r.data, r.width, r.height, (px[i] + 0.5) * sx - 0.5, (py[i] + 0.5) * sy - 0.5, data, 4 * i)
      }
      return { data }
    } catch (err) {
      log(`Texture: ${v.name} — photo unavailable for the colour check (${err?.message ?? err})`, 'warn')
      return null
    }
  }

  // Grid pixels whose pinhole ray lands on the photo and outside its mask. Null when
  // the whole window is usable (no lens, no film frame, no mask): the common case.
  async function validLut(vi, grid) {
    const v = views[vi],
      map = toPhotoOf(vi)
    const mask = settings.useMasks !== false ? v.mask : null
    if (!map && !mask) return null
    const W = grid.width,
      H = grid.height
    const gm = gridMap(vi, grid)
    let maskLut = null,
      mw = 0,
      mh = 0
    if (mask) {
      mw = Math.max(1, Math.round(v.width * grid.scale))
      mh = Math.max(1, Math.round(v.height * grid.scale))
      try {
        maskLut = await buildMaskLookup(mask, mw, mh)
      } catch (err) {
        log(`Texture: ${v.name} — mask unreadable (${err?.message ?? err}); used unmasked`, 'warn')
      }
    }
    const lut = new Uint8Array(W * H)
    for (let gy = 0; gy < H; gy++) {
      for (let gx = 0; gx < W; gx++) {
        const p = { x: gm.px[gy * W + gx], y: gm.py[gy * W + gx] }
        if (!(p.x >= -0.5 && p.y >= -0.5 && p.x <= v.width - 0.5 && p.y <= v.height - 0.5)) continue
        if (maskLut) {
          const mx = Math.min(mw - 1, Math.max(0, Math.round(((p.x + 0.5) * mw) / v.width - 0.5)))
          const my = Math.min(mh - 1, Math.max(0, Math.round(((p.y + 0.5) * mh) / v.height - 0.5)))
          if (maskLut[my * mw + mx]) continue
        }
        lut[gy * W + gx] = 1
      }
    }
    return lut
  }

  // The photo at ~2 photo pixels per texel (bilinear needs no more), never above
  // native, plus the texel-grid → raster map.
  async function loadPhoto(vi, scale) {
    const v = views[vi]
    try {
      const native = Math.max(v.width, v.height)
      const want = Math.min(1, 2 * scale)
      const r = await rasterize(v.url, want < 1 ? Math.ceil(native * want) : Infinity)
      const map = makeSampleMap({
        K: v.K,
        dist: v.dist,
        selfCal: v.selfCal,
        fiducial: v.fiducial,
        rs: v.rs ?? null,
        refraction: v.refraction ?? null,
        outScale: scale,
        srcScale: r.scaleXY ?? r.scale,
      })
      return { data: r.data, width: r.width, height: r.height, map }
    } catch (err) {
      log(`Texture: ${v.name} — photo unavailable (${err?.message ?? err})`, 'warn')
      return null
    }
  }

  return { validLut, viewImage, loadPhoto }
}
