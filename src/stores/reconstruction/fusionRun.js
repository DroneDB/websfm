// Build Dense Cloud (reconstruction/dense.js): fusion of the depth maps into the dense
// cloud, streamed over the worker pool when the maps are on disk.
//
// Moved verbatim from the store: everything it shares comes in by name.

import { msg } from '../../core/i18n/msg.js'
import { disabledUuids } from '../../core/imageEnabled.js'
import { mergeFusionCounters, logFusionStream, finishFusion } from '../../core/dense/mvs.js'
import {
  fusePlanAnswer as workerFusePlanAnswer,
  POOL_SIZE,
  cancelRun,
  isAbort,
  releaseIdleWorkers,
  endIdleWorkers,
  densify as workerDensify,
} from '../../workers/computeClient.js'
import { DEFAULT_BUDGET_BYTES, formatBytes } from '../../core/dense/memBudget.js'
import { contiguousChunks } from '../../core/dense/depthSplit.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import {
  FUSION_PLAN_SHARE,
  WIDEST_FUSION_SPLIT,
  resolveFusePosition,
  splitsFusion,
} from '../../core/dense/fusionPlan.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { joinCloudParts } from '../../core/dense/cloudParts.js'
import { bufferFailureText } from '../../core/bufferLimit.js'
import { pluralize } from '../../core/textFormat.js'
import { bigArrayCaps } from '../../core/bigArray.js'
import { progressShare } from '../../core/runSteps.js'
import { withMemoryStep, showRefusal, pageHeld } from '../memory.js'

export function createFusionRun({
  cancelled,
  denseSummary,
  depthMapInput,
  depthMaps,
  images,
  loadDepthIndexIntoMeta,
  log,
  mainSparseCloud,
  projects,
  reconStatus,
  save,
  summary,
  upsertDenseCloud,
  withRegion,
  // Keeps a cloud in its octree alone (cloudLod.js): builds the octree and lets the arrays go.
  keepInOctree = async () => false,
  // The octree of a run's slabs before there is a cloud of them, or null (cloudLod.js).
  buildOctreeOfParts = async () => null,
}) {
  // A buffer the browser refused (it arrives from the worker as a plain message) says
  // why and what to change; anything else as it is.
  const densifyErrorText = (err) =>
    bufferFailureText(
      err?.message ?? err,
      'Lower the memory budget (Settings ▸ Compute) so fusion works in slabs, or raise the point-density sample step',
    )

  // Fusion over saved maps on `workers` pool slots. The plan's preflight already counted
  // every worker's input, accumulator and the join; a plan that cannot split (small
  // scene, tight budget) runs whole on one worker without repeating the pre-passes.
  // Returns { cloud, summary }, { refused } (by the memory plan, already logged) or
  // null (superseded).
  async function densifyParallel(mapsInput, settings, budget, workers, onProgress, stillCurrent) {
    const t0 = performance.now()
    // Each worker's comparison cache (DENSE_TUNING.densifyCacheMaxMiB); the plan's
    // preflight counts it per worker. Where the planes are read into wasm memory (outside
    // the buffer pool), at least two whole depth planes if the budget allows: a reference
    // checked in several bands asks for its views once per band, and a cache of one plane
    // read them again for each. The plan counts the share a worker has on the widest split,
    // and takes the share of these workers where that fits too: what fits must not depend on
    // how many there are, as a cloud that does not is made coarser.
    const plane = Math.max(0, ...mapsInput.map((m) => 4 * (m.width ?? 0) * (m.height ?? 0)))
    const caps = bigArrayCaps()
    const cacheCap = Math.max(DENSE_TUNING.densifyCacheMaxMiB * 2 ** 20, caps.wasm ? 2 * plane : 0)
    const cacheOf = (k) => Math.floor(Math.min(cacheCap, budget / (4 * k)))
    const fuseSettings = withRegion({
      ...settings,
      memBudgetBytes: budget,
      cacheBytes: cacheOf(WIDEST_FUSION_SPLIT),
      cacheWantedBytes: cacheOf(workers),
      parallel: workers,
    })
    const PLAN_SHARE = FUSION_PLAN_SHARE
    const onLog = (m, l, c) => log(m, l, c ?? 'Dense')
    onProgress?.(0, 1, msg('progress.label.planningFusion'), 0, 'plan')
    // The plan's pre-passes over the pool (core/dense/fusionPlan.js fusionPrepassSteps):
    // worker 0 asks for each pass as a batch, the maps go in contiguous runs to the
    // fusion's `workers` slots (worker 0 too: its plan call waits meanwhile), and the parts
    // go back to it. On quarry the plan's passes were most of fusion on one worker.
    // Each share reads one map's depth and cost planes at a time: no more shares than the
    // budget holds (four 29,900 px film maps, 3.5 GB each, on four workers passed the tab's
    // pool), the whole limit where they are read into wasm memory, else the buffer share.
    const lightBytes = Math.max(0, ...mapsInput.map((m) => 8 * (m.width ?? 0) * (m.height ?? 0)))
    const room = caps.wasm && settings.ramBudgetBytes > 0 ? settings.ramBudgetBytes : budget
    const fitShares = lightBytes > 0 ? Math.max(1, Math.floor(room / (1.25 * lightBytes))) : Infinity
    const nShares = Math.max(1, Math.min(workers, mapsInput.length, fitShares))
    if (nShares < Math.min(workers, mapsInput.length))
      log(
        `Fusion plan: reading the maps on ${pluralize(nShares, 'worker')}, each holding one map's depth and cost ` +
          `(${formatBytes(lightBytes)}) within the ${formatBytes(room)} budget`,
        'info',
        'Dense',
      )
    const onPlanEvent = (ev, [token, request]) => {
      if (ev !== 'batch') return
      const shares = contiguousChunks(mapsInput.length, nShares)
      Promise.all(
        shares.map((refs, w) =>
          workerDensify(
            { maps: mapsInput, streamed: true, settings: fuseSettings, mode: 'prepass', batch: request, refs },
            { worker: w },
          ),
        ),
      )
        .then((parts) => workerFusePlanAnswer(token, parts, 0))
        .catch((err) => workerFusePlanAnswer(token, { error: String(err?.message ?? err) }, 0))
    }
    const { plan, refused } = await workerDensify(
      { maps: mapsInput, streamed: true, settings: fuseSettings, mode: 'plan', splitPlan: workers > 1 },
      {
        onLog,
        worker: 0,
        onEvent: onPlanEvent,
        onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, PLAN_SHARE * (f ?? 0), 'plan'),
      },
    )
    if (refused) return { refused }
    if (!plan || !stillCurrent()) return null
    if (plan.workers <= 1) {
      const { cloud, summary } = await workerDensify(
        { maps: mapsInput, streamed: true, settings: { ...fuseSettings, plan } },
        {
          onLog,
          worker: 0,
          onProgress: (d, t, lbl) =>
            onProgress?.(d, t, lbl, PLAN_SHARE + (1 - PLAN_SHARE) * (t > 0 ? d / t : 0), 'fuse'),
        },
      )
      return { cloud, summary }
    }
    const nM = plan.nMaps,
      nT = plan.slabs.length
    const totalCells = plan.slabs.reduce((s, x) => s + x.cells, 0) || 1
    const slabDone = new Float64Array(nT)
    const report = (lbl) => {
      let f = 0
      for (let i = 0; i < nT; i++) f += (slabDone[i] * plan.slabs[i].cells) / totalCells
      onProgress?.(Math.round(f * nT), nT, lbl, PLAN_SHARE + (1 - PLAN_SHARE) * f, 'fuse')
    }
    // Largest slabs first, so the pool does not end on one long straggler.
    const queue = plan.slabs.map((s, i) => i).sort((a, b) => plan.slabs[b].cells - plan.slabs[a].cells)
    const parts = new Array(nT),
      counters = [],
      streams = []
    // The first slab that fails ends the run: no worker takes another slab, and the ones
    // still fusing are stopped (cancelRun gives their slots fresh workers), so their
    // accumulators and finished slabs go back to the tab at once. Before, the other
    // workers fused on for minutes after "Dense cloud failed" and the page kept their
    // slabs (6 GB held into the next step).
    let failed = false
    const runner = async (w) => {
      while (queue.length && !failed) {
        const i = queue.shift()
        let res
        try {
          res = await workerDensify(
            { maps: mapsInput, streamed: true, settings: fuseSettings, mode: 'slab', plan, slab: i },
            {
              onLog,
              worker: w,
              onProgress: (d, t, lbl) => {
                slabDone[i] = Math.min(1, Math.max(0, (d - i * nM) / nM))
                report(lbl)
              },
            },
          )
        } catch (err) {
          if (!failed) {
            failed = true
            queue.length = 0
            parts.fill(undefined)
            cancelRun('fusion stopped: another slab failed')
          }
          throw err
        }
        if (failed) return
        parts[i] = res.part
        counters.push(res.counters)
        streams.push(res.stream)
        slabDone[i] = 1
        report(`slab ${i + 1}/${nT} done`)
      }
      // No slab left for this worker, so it ends now if it has no other job: its accumulator,
      // cell index and cached planes are garbage that an idle worker never collects. They
      // stayed beside the slabs still fusing, while every finished slab added its points, and
      // that was the peak of the run. The page has its slabs already.
      endIdleWorkers()
    }
    await Promise.all(Array.from({ length: plan.workers }, (_, w) => runner(w)))
    // A worker that also has a job in the background (a part of an octree) was left: it ends
    // with that job, and holds what it fused no longer than that.
    endIdleWorkers({ busyToo: true })
    if (!stillCurrent()) return null
    const merged = mergeFusionCounters(counters)
    const sum = (k) => streams.reduce((s, x) => s + (x?.[k] ?? 0), 0)
    logFusionStream(onLog, {
      compared: sum('compared'),
      culled: sum('culled'),
      skipped: sum('skipped'),
      reads: sum('reads'),
      hits: sum('hits'),
      cacheBytes: plan.cacheBytes,
      workers: plan.workers,
      loadMs: sum('loadMs'),
      eligMs: sum('eligMs'),
      checkMs: sum('checkMs'),
    })
    const { summary } = finishFusion(plan, merged, [], onLog)
    const n = parts.reduce((total, p) => total + p.count, 0)
    log(
      `Dense cloud: fused ${nM} depth maps → ${n} points in ${((performance.now() - t0) / 1000).toFixed(1)}s ` +
        `(${nT} slabs on ${plan.workers} workers)`,
      n === 0 ? 'error' : 'info',
      'Dense',
    )
    onProgress?.(1, 1, msg('progress.label.done'), 1)
    return { parts, summary }
  }

  // Dense Stage B — fuse the Stage A depth maps into a coloured dense cloud.
  // The saved maps of the images that are not disabled (core/imageEnabled.js): a
  // disabled image's map, kept from before, stays out of fusion and the orthophoto.
  function enabledMaps(maps, what) {
    const off = disabledUuids(images.value)
    if (!off.size) return maps
    const kept = maps.filter((m) => !off.has(m.uuid))
    if (kept.length < maps.length)
      log(
        `${pluralize(maps.length - kept.length, 'depth map')} of disabled images left out of ${what}`,
        'info',
        'Dense',
      )
    return kept
  }

  // `heldWithin`: a budget that is one step's working memory has never been fusion's alone.
  // A cloud past the buffer pool sits in the same memory as the one it replaces, and a
  // plan with the whole value beside a 95 M-point cloud peaked at 17.7 GB.
  // The fusion's share of the bar; the octree, the step's last part, takes the rest.
  const FUSION_SHARE = 0.75

  // The dense cloud is stored once, in its octree, so building it is part of this step:
  // what reads the cloud next cannot wait for it. It starts once the fusion's memory is
  // released.
  const densify = async (settings = {}, onProgress) => {
    const done = await withMemoryStep('dense', settings, { source: 'Dense', heldWithin: true }, (step) =>
      runDensify(step, progressShare(onProgress, 0, FUSION_SHARE)),
    )
    if (typeof done !== 'function') return done
    try {
      await done(progressShare(onProgress, FUSION_SHARE, 1 - FUSION_SHARE, 'octree'))
    } catch (err) {
      if (!cancelled(err, 'Dense cloud', 'Dense')) throw err
      // The cloud is made: it is saved as it is, and gets its octree in the background.
      await save()
    }
  }

  // A plan that does not fit says what it needs (the plan logged the details).
  function refusedForMemory(step, { needBytes, availableBytes }) {
    showRefusal(step.refusal(needBytes, 'dense', availableBytes))
    reconStatus.value = 'error'
    return { refused: true }
  }

  async function runDensify(step, onProgress) {
    let settings = step.settings
    const projectId = projects.currentProjectId,
      sparse = mainSparseCloud.value
    const stillCurrent = () => projectId === projects.currentProjectId && sparse === mainSparseCloud.value
    const tRun = performance.now()
    // The cloud of a run that fused in slabs: its octree first, built from the slabs where
    // they are, so no joined array is made. Where there is none to be had they are joined,
    // and the cloud is made as any other; so they are on a Cancel, which keeps the cloud.
    // → the cloud, or null where its project is no longer open
    const cloudOfParts = async (parts, summarise, onOctreeProgress) => {
      const replace = !!settings.replaceMain
      const put = (lod) => {
        if (projects.currentProjectId !== projectId) return null
        summarise()
        return upsertDenseCloud(lod ? { count: lod.points, lod } : joinCloudParts(parts), { replace })
      }
      let lod
      try {
        lod = await buildOctreeOfParts(parts, onOctreeProgress)
      } catch (err) {
        if (isAbort(err)) put(null)
        throw err
      }
      return put(lod)
    }
    // What is left of the run once the points are fused, as a function that densify calls
    // outside the fusion's memory: the octree, the run's closing line (docs/conventions.md
    // ▸ The console) and the save. `made`: the cloud, or { parts } of one not made yet.
    const finisher = (made, nMaps, runSummary) => {
      // The run's numbers go with its cloud at once: a Cancel while the octree is stored
      // keeps both. wallMs: the wall clock of the run (the Quality Report's run strip).
      const summarise = () =>
        (denseSummary.value = runSummary ? { ...runSummary, wallMs: performance.now() - tRun } : null)
      if (!made.parts) summarise()
      return async (onOctreeProgress) => {
        const cloud = made.parts ? await cloudOfParts(made.parts, summarise, onOctreeProgress) : made
        if (!cloud) return
        // Where the cloud has its arrays yet.
        await keepInOctree(cloud.id, onOctreeProgress)
        log(
          `Dense cloud "${cloud.name}": ${cloud.count.toLocaleString('en')} points from ` +
            `${pluralize(nMaps, 'depth map')} in ${((performance.now() - tRun) / 1000).toFixed(1)} s`,
          'success',
          'Dense',
        )
        summarise()
        reconStatus.value = 'done'
        await save()
      }
    }
    let input
    try {
      input = await depthMapInput()
    } catch (err) {
      log(`Dense cloud failed: ${err.message}`, 'error', 'Dense')
      return
    }
    const { streamed } = input
    const maps = enabledMaps(input.maps, 'the dense cloud')
    if (!maps.length) {
      log('Compute depth maps before building the dense cloud', 'warn', 'Dense')
      return
    }
    // Stage B pre-flight: fusion itself measures the merged cell count (at the real
    // merge cell, step and region) and refuses over budget before its consistency
    // pass, returning the transferred buffers home — a pixel-count guess here could
    // not see the merge cell, the step or the view overlap. Same budget knob as Stage A.
    const budget = settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES
    // The step's allowance already leaves out what the open project holds (its clouds, the
    // previous dense cloud among them until the new one replaces it, and the reference
    // rasters' decoded planes).
    const { bytes: held } = pageHeld()
    if (held > 0)
      log(
        `The open project holds ${formatBytes(held)} of point data and reference rasters in this tab`,
        'debug',
        'Dense',
      )
    // An 'auto' Point position follows the project's scene type (fusionPlan.js
    // resolveFusePosition, resolved where fusion reads it).
    const sceneType = projects.currentSceneType ?? null
    if (settings.position == null || settings.position === 'auto')
      log(
        `Point position auto → ${resolveFusePosition('auto', sceneType) === 'mean' ? 'mean of the agreeing views' : 'own depth map'} ` +
          `(${sceneType === 'object' ? 'object capture' : 'aerial / mapping'} project)`,
        'info',
        'Dense',
      )
    // Debug ▸ Flags ▸ Dense Cloud: fusion's internal values, over tuning.js (core/help/consoleSettings.js ▸ fuse).
    settings = applyTuningOverrides('fuse', { ...settings, sceneType }, (m) => log(m, 'warn', 'Dense'))
    if (streamed)
      log('Reading saved maps on demand (one reference + one comparison); releasing planes after use', 'info', 'Dense')
    // Start from fresh workers: the pool's idle ones still hold the depth filter's
    // caches as uncollected garbage, charged to the tab's shared buffer pool.
    releaseIdleWorkers()
    reconStatus.value = 'running'
    // Transfer (not clone) each map's depth/cost/rgb buffers to the worker — they're
    // the bulk of dense memory, and a clone briefly doubles it (the fusion OOM's
    // secondary contributor). The per-map display PNG (displayBlob) is display-only,
    // so strip it from the wire payload entirely. The worker returns the buffers so
    // we re-attach them below; until then the store's copies are detached.
    // Resolve uuid → filename for the fusion progress/log labels. Deliberately derived
    // here rather than persisted in the depth-map index: the image list is the authority
    // on names (a rename must not leave a stale copy in the sidecar), and a restored
    // project has the list but no name on the map. Falls back to a uuid fragment in
    // core/dense/mvs.js when the image is gone.
    const nameByUuid = new Map(images.value.map((im) => [im.uuid, im.name]))
    const mapsInput = streamed
      ? maps.map((m) => ({ ...m, name: nameByUuid.get(m.uuid) }))
      : maps.map((m) => ({
          uuid: m.uuid,
          name: m.name ?? nameByUuid.get(m.uuid),
          width: m.width,
          height: m.height,
          K: m.K,
          R: m.R,
          t: m.t,
          depth: m.depth,
          cost: m.cost,
          rgb: m.rgb,
          normals: m.normals || null,
        }))
    const transfer = []
    for (const m of streamed ? [] : mapsInput) {
      transfer.push(m.depth.buffer, m.cost.buffer, m.rgb.buffer)
      if (m.normals) transfer.push(m.normals.buffer)
    }
    // Saved maps can be read by every worker, so fusion CAN split over the pool: one
    // worker plans (pre-passes + slab layout), then the slabs run in parallel, each
    // exact on its own (core/dense/mvs.js fusionSteps), and are joined in the cloud's order.
    // Up to DENSE_TUNING.fuseWorkers (quarry at Medium: 8 workers 308 s, one 478 s), from
    // the size splitsFusion says on; a pool of one plans the same way, so it makes the same
    // cloud under the same budget.
    if (streamed && splitsFusion(maps)) {
      const workers = Math.max(1, Math.min(POOL_SIZE, DENSE_TUNING.fuseWorkers ?? 1))
      try {
        const done = await densifyParallel(mapsInput, settings, budget, workers, onProgress, stillCurrent)
        if (!stillCurrent() || !done) {
          if (!done) reconStatus.value = 'error'
          return
        }
        if (done.refused) return refusedForMemory(step, done.refused)
        const made = done.parts
          ? { parts: done.parts }
          : upsertDenseCloud(done.cloud, { replace: !!settings.replaceMain })
        return finisher(made, maps.length, done.summary)
      } catch (err) {
        // Whatever the slab workers still hold goes back to the tab before the next step.
        releaseIdleWorkers()
        if (!stillCurrent()) return
        if (cancelled(err, 'Dense cloud', 'Dense')) return
        log(`Dense cloud failed: ${densifyErrorText(err)}`, 'error', 'Dense')
        reconStatus.value = 'error'
      }
      return
    }
    try {
      const {
        cloud,
        summary: dSummary,
        refused,
        mapBuffers,
      } = await workerDensify(
        { maps: mapsInput, streamed, settings: withRegion({ ...settings, memBudgetBytes: budget }) },
        {
          onLog: (m, l, c) => log(m, l, c ?? 'Dense'),
          onProgress: (d, t, lbl, f, phase) => onProgress?.(d, t, lbl, f, phase),
          transfer,
        },
      )
      if (!stillCurrent()) return
      // Re-attach the round-tripped buffers so ortho / a second densify still work.
      if (mapBuffers) {
        for (const mb of mapBuffers) {
          const m = depthMaps.value.get(mb.uuid)
          if (m) {
            m.depth = mb.depth
            m.cost = mb.cost
            m.rgb = mb.rgb
            if (mb.normals) m.normals = mb.normals
          }
        }
      }
      // Refused by fusion's measured pre-flight (logged there with its numbers).
      if (refused) return refusedForMemory(step, refused)
      // The worker returns the cloud already split (Float32 pos, Uint8 col, Float32
      // world-space normals for the Poisson mesh), assembled from its fusion slabs.
      return finisher(upsertDenseCloud(cloud, { replace: !!settings.replaceMain }), maps.length, dSummary)
    } catch (err) {
      if (!stillCurrent()) return
      // The buffers were transferred out; if the worker failed before returning them
      // they're detached (dead). Drop the in-memory cache so ortho / re-densify don't
      // read empty buffers. The planes are on disk now, so point the store back at the
      // saved index: a retry rehydrates from OPFS instead of forcing a Stage A re-run.
      depthMaps.value = new Map()
      const recovered = await loadDepthIndexIntoMeta()
      // A Cancel is a cancel here too (the parallel path's rule), whatever went with it.
      if (cancelled(err, 'Dense cloud', 'Dense')) {
        if (!recovered)
          log(
            'The depth maps were held in memory only and ended with the cancelled run: run Depth Maps again ' +
              'before Dense Cloud',
            'warn',
            'Dense',
          )
        return
      }
      log(
        `Dense cloud failed: ${densifyErrorText(err)}. Depth maps were released to the worker` +
          (recovered
            ? ' — they will be reloaded from disk on the next attempt.'
            : ' and must be recomputed before retrying.'),
        'error',
        'Dense',
      )
      reconStatus.value = 'error'
    }
  }

  return { densify, densifyParallel }
}
