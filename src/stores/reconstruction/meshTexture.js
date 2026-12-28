import { msg } from '../../core/i18n/msg.js'
import { markRaw } from 'vue'
import { isImageEnabled } from '../../core/imageEnabled.js'
import {
  POOL_SIZE,
  textureBegin,
  textureMeasure,
  textureVisibility,
  textureLayout,
  textureBake,
  textureBakeAdd,
  textureFinish,
  textureAbort,
  isAbort,
  throwIfCancelled,
} from '../../workers/computeClient.js'
import { photoSourceOf } from '../../utils/image.js'
import { relativeQuality } from '../../core/features/imageQuality.js'
import { pluralize } from '../../core/textFormat.js'
import { rollingShutterWarps } from '../../core/sfm/rollingShutter.js'
import { exposureOf } from '../../core/products/colourGains.js'
import { pageBytes } from '../../core/bigArray.js'
import { formatBytes } from '../../core/dense/memBudget.js'
import { reserveFor, withMemoryStep, showRefusal } from '../memory.js'
import { createGpuRunLimits } from '../gpuStep.js'
import { createGpuLeave } from '../leftGpu.js'
import { madeText } from '../../core/leftGpu.js'
import { timeFor } from '../../core/runTimes.js'
import { limitAfterLoss, planTextureVram } from '../../core/vramPlan.js'
import { withoutBudget } from '../../core/memLedger.js'
import { rateEntry, rateOf } from '../../core/rateProbe.js'
import { TEXTURE_TUNING } from '../../core/tuning.js'
import { decisionText, planStep } from '../stepDecision.js'

// Tools ▸ Mesh ▾ ▸ Texture (dev/planning/plan-texture.md): a NEW mesh with per-vertex
// UVs and JPEG atlas pages, textured from the registered photos. Like every mesh tool
// it leaves its source alone.
export function createMeshTexture({
  addDerivedMesh,
  clouds,
  frameModelFor,
  images,
  imagesStore,
  log,
  mainSparseCloud,
  reconStatus,
  save,
  // As in productRuns.js: it may wait, so the run reads its inputs before it.
  withLodBuildsHeld = (step) => step(),
}) {
  // { sourceId, settings, name } → the new cloud, or null (refused, failed, empty).
  async function textureMesh({ sourceId, settings = {}, name } = {}, onProgress) {
    const tRun = performance.now()
    const source = clouds.value.find((c) => c.id === sourceId && c.kind === 'mesh')
    if (!source?.count) {
      log('Texture: choose a mesh to texture', 'warn', 'Products')
      return null
    }
    const inputs = textureInputs()
    return withLodBuildsHeld(() => buildTexturedMesh({ tRun, source, settings, name, inputs }, onProgress))
  }

  // textureMesh's run, on the inputs it read when it was started.
  async function buildTexturedMesh({ tRun, source, settings, name, inputs }, onProgress) {
    const prev = reconStatus.value
    reconStatus.value = 'running'
    try {
      const res = await textureGeometry(
        { pos: source.pos.slice(), idx: source.idx.slice(), col: source.col?.slice() ?? null },
        settings,
        onProgress,
        inputs,
      )
      if (!res) {
        reconStatus.value = prev
        return null
      }
      const cloud = addDerivedMesh(
        { ...res.mesh, uv: res.mesh.uv, texture: res.texture },
        {
          name: name || `${source.name} (textured)`,
          imported: !!source.imported,
          from: [source],
        },
      )
      cloud.textureSummary = {
        ...res.summary,
        sourceId: source.id,
        sourceName: source.name,
        settings: withoutBudget(settings),
      }
      // Show the result in place of its source; the source stays one toggle away.
      source.visible = false
      log(
        `Textured mesh "${cloud.name}": ${res.mesh.count.toLocaleString('en')} triangles, ` +
          `${pluralize(res.texture.pages.length, 'texture page')} in ${((performance.now() - tRun) / 1000).toFixed(1)} s`,
        'success',
        'Products',
      )
      reconStatus.value = 'done'
      await save()
      return cloud
    } catch (err) {
      // Cancel ends the workers: the run stopped, it did not fail.
      if (isAbort(err)) {
        log('Texture cancelled', 'info', 'Products')
        reconStatus.value = 'idle'
        return null
      }
      log(`Texture failed: ${err?.message ?? err}`, 'error', 'Products')
      showRefusal(err)
      reconStatus.value = 'error'
      return null
    }
  }

  // What a texture run reads of the project.
  const textureInputs = () => ({
    sparse: mainSparseCloud.value,
    frameModel: frameModelFor.value,
    images: images.value,
  })

  // The photo texture of a mesh's geometry ({ pos, idx, col? }, copies the run may hand
  // over to the workers), from the registered photos of the main sparse model: the run's
  // { mesh (with uv, its vertices split along the seams), texture, summary }, or null
  // (logged) when no photo can texture it. Texture Mesh and Build Mesh ▸ Texture share it.
  const textureGeometry = (geometry, settings = {}, onProgress, inputs = textureInputs()) =>
    withMemoryStep('texture', settings, { gpu: !!settings.useGpu, source: 'Products' }, (step) =>
      bakeTexture(geometry, step, onProgress, inputs),
    )

  async function bakeTexture({ pos, idx, col = null }, step, onProgress, inputs) {
    const { settings } = step
    const { sparse, frameModel, images } = inputs
    const cameras = sparse?.cameras
    if (!cameras?.size) {
      log('Texture: needs a sparse model with registered cameras', 'error', 'Products')
      return null
    }
    // A rolling-shutter photo is read on its principal row's pose (RSH-4).
    const rsWarps = rollingShutterWarps(cameras, sparse.points)
    const imagesByUuid = new Map(images.map((im) => [im.uuid, im]))
    const views = []
    let unready = 0
    let disabled = 0
    for (const im of images) {
      const cam = cameras.get(im.uuid)
      if (!cam) continue
      // Disabled (core/imageEnabled.js): no colour from it.
      if (!isImageEnabled(im)) {
        disabled++
        continue
      }
      // A TIFF's lossless compute source may still be encoding right after ingest; a
      // Cancel while it waits stops the run here.
      throwIfCancelled()
      try {
        await imagesStore.whenComputeReady(im)
      } catch {
        unready++
        continue
      }
      const { dist, selfCal, fiducial, refraction } = frameModel(im)
      views.push({
        uuid: im.uuid,
        name: im.name,
        url: photoSourceOf(im),
        R: cam.R.map((row) => [...row]),
        t: [...cam.t],
        K: { fx: cam.K.fx, fy: cam.K.fy, cx: cam.K.cx, cy: cam.K.cy },
        // The photo in scan pixels; without metadata, the extent K implies.
        width: im.meta?.width || Math.round(2 * (cam.K.cx + 0.5)),
        height: im.meta?.height || Math.round(2 * (cam.K.cy + 0.5)),
        dist,
        selfCal,
        fiducial,
        rs: rsWarps.get(im.uuid) ?? null,
        refraction: refraction ?? null,
        exposure: exposureOf(im.meta),
        mask: settings.useMasks !== false ? (im.mask?.blob ?? null) : null,
      })
    }
    if (unready) log(`Texture: ${pluralize(unready, 'photo')} not readable yet were left out`, 'warn', 'Products')
    if (disabled) log(`Texture: ${pluralize(disabled, 'disabled photo')} left out`, 'info', 'Products')
    // Sharpness (Tools ▸ Images ▸ Image quality, when it was run): a photo blurrier than
    // the batch's median scores proportionally less, so a sharper one of similar
    // resolution wins its faces. Never below 0.3: blur is not occlusion.
    const rel = relativeQuality(views.map((v) => imagesByUuid.get(v.uuid)?.quality?.sharpness ?? null))
    let weighted = 0
    views.forEach((v, i) => {
      if (rel[i] != null && rel[i] < 1) {
        v.weight = Math.max(0.3, rel[i])
        weighted++
      }
    })
    if (weighted)
      log(
        `Texture: ${pluralize(weighted, 'blurrier photo')} weighted down by their image-quality sharpness`,
        'info',
        'Products',
      )
    if (!views.length) {
      log('Texture: no registered photo is available', 'error', 'Products')
      return null
    }
    const transfer = [pos.buffer, idx.buffer]
    if (col) transfer.push(col.buffer)
    return runTexture({ mesh: { pos, idx, col }, views, settings }, transfer, onProgress, step)
  }

  // The run on the pool (workers/ops/texture.js): worker 0 holds it (begin, layout, the
  // pasting of baked blocks, finish); the visibility and the bake go out in shares of the
  // views, one per worker, as many as the memory budget gives room for. A visibility share
  // is a run of view parts (VISIBILITY_PARTS; each view costs about the same); a bake share
  // a run of photos of about equal work (texels to fill, plus a decode each), on the workers
  // other than 0 when there are three or more, so worker 0 pastes their blocks as they
  // arrive.
  async function runTexture(input, transfer, onProgress, step) {
    const onLog = (m, l, c) => log(m, l, c ?? 'Products')
    const runId = `texture-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const { views, settings } = input
    const want = POOL_SIZE
    let begun = false
    try {
      const begin = await textureBegin(
        { runId, ...input, settings: { ...settings, shares: want, parts: VISIBILITY_PARTS } },
        { worker: 0, onLog, transfer },
      )
      begun = true
      const { pos, idx, shares, bakeShares: bakeRoom } = begin
      const shareSettings = { ...settings, maxPages: begin.maxPages }

      // 1 · Visibility, on the processor chosen for its z-buffers.
      const V = views.length
      const viewParts = runs(V, Math.min(VISIBILITY_PARTS, V)).map(([a, b]) =>
        Array.from({ length: b - a }, (_, i) => a + i),
      )
      const sharesOf = (n) =>
        runs(viewParts.length, Math.min(n, viewParts.length)).map(([a, b]) => viewParts.slice(a, b))
      // On the GPU each worker holds a copy of the mesh: as many as its memory takes.
      const gpuRun = settings.useGpu
        ? await createGpuRunLimits({ useGpu: true, log, source: 'Products', holdsState: true })
        : null
      gpuRun?.leave(step.gpuRoom())
      const fitCopies = () =>
        gpuRun?.limits &&
        gpuRun.plan((limits) =>
          planTextureVram({
            vertices: pos.length / 3,
            faces: idx.length / 3,
            bufferSide: shareSettings.bufferSide ?? TEXTURE_TUNING.bufferSide,
            copies: sharesOf(shares).length,
            limits,
          }),
        )
      let fit = await fitCopies()
      if (fit && !fit.gpu)
        log(
          `Texture: one copy of the mesh needs ${formatBytes(fit.bytes)} of GPU memory and a buffer of ` +
            `${formatBytes(fit.bufferBytes)}, more than this GPU gives — the depth pass on the CPU`,
          'warn',
          'Products',
          { fallback: true },
        )
      const noRoom = !!fit && !fit.gpu
      let viewShares = sharesOf(fit?.gpu ? fit.items : shares)
      const planSettings = noRoom ? { ...shareSettings, useGpu: false } : shareSettings
      const mesh = { runId, pos, idx, views, settings: planSettings }
      const plan = await planTexture(mesh, viewShares, begin.engine, {
        onLog,
        onMeasure: () => onProgress?.(0, V, msg('progress.label.timingDepth'), 0),
      })
      // On the CPU no copy limits the workers, unless they already hold the mesh they measured on.
      if (plan.backend === 'wasm' && !plan.loaded) viewShares = sharesOf(shares)
      else if (fit) {
        log(
          `Texture: planned GPU memory ${formatBytes(fit.bytes)} (${pluralize(fit.items, 'copy', 'copies')} of ` +
            `the mesh at most, largest buffer ${formatBytes(fit.bufferBytes)})`,
          'info',
          'Products',
        )
        reserveFor({ step: 'texture', vramBytes: fit.bytes })
      }
      if (plan.measured && !plan.measured.failed) {
        const { gpu, cpu } = plan.measured
        const perS = (rate) => rate?.toLocaleString('en', { maximumSignificantDigits: 3 }) ?? 'none in the time limit'
        log(`Texture: measured the depth pass, photos a second: GPU ${perS(gpu)}, CPU ${perS(cpu)}`, 'info', 'Products')
      }
      const leaving = createGpuLeave({
        step: 'texture',
        source: 'Products',
        log,
        // The rate is of the workers it was measured on together.
        timeLeft: (rate, left) =>
          timeFor(rate ? { cpu: rate } : plan.rates, 'cpu', rate ? left : (left * plan.workers) / viewShares.length),
        enough: () => viewShares.length,
      })
      // A part whose check fails goes on on the CPU, and the next one asks the GPU again. One
      // alone can be its view's fault and costs little: a line in the log. With half of them
      // the run takes the CPU's time, which is said. The same parts fail on any number of
      // workers, so whether it is said does not depend on that.
      let failedParts = 0
      const mostFailed = () => 2 * failedParts >= viewParts.length
      const checkFailed = () => {
        failedParts++
        if (mostFailed()) leaving.leave('gpu-check', { again: 'no' })
      }
      const visibility = (input) => {
        leaving.units(0, V)
        failedParts = 0
        const seen = new Array(viewShares.length).fill(0)
        const tickVis = () => {
          const d = seen.reduce((a, b) => a + b, 0)
          leaving.units(d, V)
          onProgress?.(d, V, msg('progress.label.facePhotos'), (0.55 * d) / V)
        }
        return Promise.all(
          viewShares.map((viewLists, k) =>
            textureVisibility(
              { ...input, viewLists },
              {
                worker: k,
                onLog,
                onProgress: (d) => {
                  seen[k] = d
                  tickVis()
                },
                onEvent: (ev) => ev === 'gpuCheckFailed' && checkFailed(),
              },
            ),
          ),
        )
      }
      // Workers that measured have their share of the mesh already, for the views they measured.
      const { backend, gpuShare } = plan
      const gpuPass = (of) => visibility({ ...of, useGpu: backend !== 'wasm', gpuShare })
      let vis = await gpuPass(plan.loaded ? { runId } : mesh)
      let lost = vis.find((v) => v.lost)
      // A first lost device: the z-buffers again on new ones, within half the memory.
      if (lost?.deviceLost && gpuRun?.limits) {
        const at = Date.now()
        const { vramBytes: limitBytes, atLeastBytes, lastLossAt } = gpuRun.limits
        const next = limitAfterLoss({ limitBytes, plannedBytes: fit.bytes, atLeastBytes, lastLossAt, now: at })
        gpuRun.lost({ at, vramBytes: next })
        fit = next == null ? null : await fitCopies()
        if (fit?.gpu) {
          viewShares = sharesOf(fit.items)
          log(
            `Texture: the GPU device was lost (${lost.lost}); all photos again on a new one, within ` +
              `${formatBytes(next)} of GPU memory`,
            'warn',
            'Products',
            { fallback: true },
          )
          leaving.back() // (the checks can have failed before: all parts are checked anew)
          vis = await gpuPass(mesh)
          lost = vis.find((v) => v.lost)
        }
      }
      if (lost) {
        log(`Texture: GPU depth pass failed (${lost.lost}); all photos again, using the CPU`, 'warn', 'Products', {
          fallback: true,
        })
        viewShares = sharesOf(shares)
        leaving.units(0, V)
        leaving.back() // (as above)
        leaving.leave(lost.deviceLost ? 'device-lost' : 'gpu-failed', { again: 'yes' })
        vis = await visibility({ ...mesh, useGpu: false, gpuShare: null })
      }
      const gpu = vis.map((v) => v.gpu)
      // A part whose check failed went on on the CPU (workers/ops/texture.js says how far off).
      if (!lost && !mostFailed() && backend !== 'wasm' && gpu.some((g) => g.state === 'off'))
        log(
          "Texture: the GPU's results did not match the CPU's in a part of the photos, which the CPU made",
          'warn',
          'Products',
          { fallback: true },
        )
      const onGpu = gpu.filter((g) => g.agree != null)
      if (onGpu.length)
        log(
          `Texture: z-buffers on the GPU in ${pluralize(onGpu.length, 'worker')}, each checked against the CPU pass ` +
            `(lowest agreement ${(100 * Math.min(...onGpu.map((g) => g.agree))).toFixed(2)} %)`,
          'info',
          'Products',
        )
      const byGpu = gpu.reduce((a, g) => a + g.buffers, 0)
      const where = byGpu === V ? 'on the GPU' : byGpu ? 'split between GPU and CPU' : 'on the CPU'
      log(
        `Texture: depth pass ${where}: ${madeText({ gpu: byGpu, cpu: V - byGpu }, 'photos')}; ${decisionText(plan)}`,
        'info',
        'Products',
      )

      // 2–4 · Selection, charts, packing.
      onProgress?.(0, 1, msg('progress.label.facePick'), 0.56)
      const parts = vis.flatMap((v) => v.parts)
      const { layout, entries, sampling } = await textureLayout(
        { runId, parts },
        { worker: 0, onLog, transfer: parts.flatMap(partTransfer) },
      )

      // 5 · Bake.
      const bakeWorkers = bakeRoom >= 3 ? bakeRoom - 1 : bakeRoom
      const cost = entries.map(
        ([, list]) => list.reduce((a, p) => a + layout.pieces.w[p] * layout.pieces.h[p], 0) + BAKE_DECODE_TEXELS,
      )
      const bakeShares = weightedRuns(cost, Math.min(bakeWorkers, entries.length)).map(([a, b]) => entries.slice(a, b))
      const baked = new Array(bakeShares.length).fill(0)
      const tickBake = () => {
        const d = baked.reduce((a, b) => a + b, 0)
        onProgress?.(
          d,
          entries.length,
          msg('progress.label.copyingAtlas'),
          0.6 + (0.35 * d) / Math.max(1, entries.length),
        )
      }
      const firstBaker = bakeShares.length < bakeRoom ? 1 : 0
      let decoded = 0
      const failed = []
      const obs = await Promise.all(
        bakeShares.map(async (share, k) => {
          const r = await textureBake(
            { pos, idx, views, settings: shareSettings, layout, entries: share, sampling },
            {
              worker: firstBaker + k,
              onLog,
              onProgress: (d) => {
                baked[k] = d
                tickBake()
              },
            },
          )
          decoded += r.decoded
          failed.push(...r.failed)
          await textureBakeAdd(
            { runId, list: r.list, data: r.data },
            { worker: 0, transfer: [r.data.buffer, r.list.buffer] },
          )
          return r.obs
        }),
      )
      log(
        `Texture: visibility in ${pluralize(viewShares.length, 'worker')}, the bake in ${pluralize(bakeShares.length, 'worker')}` +
          (shares < want || bakeRoom < want
            ? ` (the memory budget gives each about ${formatBytes(begin.perShare)}, room for ${shares} and ${bakeRoom})`
            : ''),
        'info',
        'Products',
      )

      // 6–7 · Levelling, seams, output.
      const res = await textureFinish(
        { runId, decoded, failed: failed.sort((a, b) => a - b), obs: sampling ? obs : [] },
        { worker: 0, onLog, onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f) },
      )
      begun = false
      return { ...res, summary: { ...res.summary, made: { gpu: byGpu, cpu: V - byGpu } } }
    } finally {
      if (begun) textureAbort(runId, { worker: 0 }).catch(() => {})
    }
  }

  // Where the z-buffers of the visibility run. GPU and CPU do not give the same ones (the
  // rasterisers differ along edges), so the run is never split by its own speed. The CPU's
  // share of a split would also take the workers that feed the GPU, so no split is chosen.
  // → planStep's plan, with `loaded`: the workers have `mesh` from the measurement.
  async function planTexture(mesh, viewShares, engine, { onLog, onMeasure }) {
    const { runId, idx, views, settings } = mesh
    const tilePx = settings.bufferSide ?? TEXTURE_TUNING.bufferSide
    const work = {
      units: views.length,
      // Most of a GPU pass is reading its pixels back; the CPU's time follows the faces.
      unitCost: { gpu: tilePx ** 2, cpu: idx.length / 3 },
      workers: viewShares.length,
      tilePx,
      equalResults: false,
      split: false,
      keepsChoice: true,
      slowGpuRate: TEXTURE_TUNING.slowGpuPxPerS,
    }
    let loaded = false
    // All workers at once in every phase, each with the first views of its share.
    const measure = async ({ limitMs, leastCpu }) => {
      const all = (input) =>
        Promise.all(
          viewShares.map((viewLists, k) => textureMeasure({ runId, viewLists, ...input }, { worker: k, onLog })),
        )
      // → rateOf's rate, or { failed }: that of the timed views, which all workers make one by
      // one together, so that each has made as many. That of the start, which is lower, as
      // everything was made ready in it, where no timed view ended in the limit, and where the
      // rate would still be under `least`.
      const rate = async (side, least = 0) => {
        const longest = (times) => Math.max(...times.map((t) => t.ms))
        let times = await all({ phase: 'start', side, limitMs })
        let got = rateOf(times, { limitMs })
        let used = longest(times),
          wallMs = 0,
          units = 0
        while (times.every((t) => t.done) && units < TIMED_VIEWS * times.length && wallMs < TIMED_MS) {
          if (!units && START_FACTOR * got.rate < least) break
          // A pass of the CPU cannot be ended at the limit, so one that would pass it is not begun.
          if (side === 'cpu' && used + longest(times) > limitMs) break
          times = await all({ phase: 'run', side })
          if (!times.every((t) => t.done)) break
          used += longest(times)
          wallMs += longest(times)
          units += times.length
          got = rateOf(times, { units, wallMs, limitMs })
        }
        const failed = times.find((t) => t.failed != null)?.failed
        return failed != null ? { failed } : got
      }
      onMeasure()
      try {
        await all({ phase: 'load', ...mesh })
        loaded = true
        const gpu = await rate('gpu')
        if (gpu.failed != null) {
          log(`Texture: the GPU could not be timed (${gpu.failed}); using the CPU`, 'warn', 'Products', {
            fallback: true,
          })
          return rateEntry({ failed: { gpu: gpu.failed } })
        }
        const cpu = await rate('cpu', gpu.rate ? leastCpu(gpu.rate) : 0)
        if (cpu.failed == null) return rateEntry({ gpu, cpu })
        log(`Texture: the CPU could not be timed (${cpu.failed}); on the GPU`, 'warn', 'Products')
        return null
      } catch (err) {
        all({ phase: 'end' }).catch(() => {})
        throw err
      }
    }
    const plan = await planStep('texture', work, {
      engine,
      useGpu: !!settings.useGpu,
      log,
      source: 'Products',
      measure,
    })
    return { ...plan, loaded }
  }

  return { textureMesh, textureGeometry }
}

// The parts the views are cut into for the visibility, whatever the number of workers.
// Where views score a face exactly the same, which of them stay among its best follows
// from the cut, and so does the view the GPU is checked on: with a part per worker, the
// texture would depend on their number. As many parts as the pool has workers at most.
const VISIBILITY_PARTS = 8

// The timing of the depth pass, after the view that starts a processor: views for each worker
// until these have taken TIMED_MS, which is long against the few ms by which the workers start
// apart, and at most TIMED_VIEWS, as each is held in memory.
const TIMED_MS = 100
const TIMED_VIEWS = 2
// How much slower the first view on the CPU can be than the next ones, as its code is not
// compiled yet: 1.1 to 2.0 times for meshes of 10,000 to 2.6 million faces.
const START_FACTOR = 2.5

// A bake share's weight per photo, besides its texels: about what decoding one costs.
const BAKE_DECODE_TEXELS = 5e6

// [0, n) in `k` runs of about equal length, as [from, to).
function runs(n, k) {
  return Array.from({ length: k }, (_, i) => [Math.floor((i * n) / k), Math.floor(((i + 1) * n) / k)])
}

// The items in `k` consecutive runs of about equal total `weight`, as [from, to); none empty.
function weightedRuns(weight, k) {
  const n = weight.length,
    total = weight.reduce((a, b) => a + b, 0)
  const out = []
  let from = 0,
    acc = 0
  for (let i = 0; i < n && out.length < k - 1; i++) {
    acc += weight[i]
    const left = n - i - 1
    if (acc >= (total * (out.length + 1)) / k || left === k - out.length - 1) {
      out.push([from, i + 1])
      from = i + 1
    }
  }
  if (from < n) out.push([from, n])
  return out
}

// A visibility part's buffers, to hand on to the layout.
function partTransfer(part) {
  const out = [part.seenBy.buffer]
  for (const sp of [part.main, part.fallback])
    if (sp) for (const a of [sp.face, sp.n, sp.view, sp.score, sp.colour]) if (a) out.push(a.buffer)
  return out
}

// The atlas pages of a textured mesh as Blobs (the viewer and the exporters). A Blob
// refuses a shared view (a texture loaded into shared memory): such a page is copied.
export function texturePageBlobs(texture) {
  if (!texture?.data || !texture.pages?.length) return []
  return texture.pages.map((p) => new Blob([pageBytes(texture.data, p)], { type: p.type }))
}

// Plain-object form of the texture for in-memory clouds (markRaw: large typed data).
export const rawTexture = (texture) =>
  texture
    ? markRaw({
        data: texture.data,
        pages: texture.pages.map((p) => ({ ...p })),
        groups: texture.groups.map((g) => ({ ...g })),
      })
    : null
