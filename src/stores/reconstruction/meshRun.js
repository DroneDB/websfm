// Build Mesh (reconstruction/dense.js): Poisson meshing of a cloud on the worker pool,
// with the depth maps as optional extra input.
//
// Moved verbatim from the store: everything it shares comes in by name.

import { toRaw } from 'vue'
import { meshSteps, progressShare } from '../../core/runSteps.js'
import { meshDepthBasis, tileTask } from '../../core/products/mesh.js'
import { regionContains } from '../../core/products/region.js'
import {
  POOL_SIZE,
  isAbort,
  releaseIdleWorkers,
  endIdleWorkers,
  recycleWorker,
  meshify as workerMeshify,
  meshPrepare as workerMeshPrepare,
  meshTile as workerMeshTile,
  meshFinish as workerMeshFinish,
} from '../../workers/computeClient.js'
import { formatBytes } from '../../core/formatBytes.js'
import { pluralize } from '../../core/textFormat.js'
import { msg } from '../../core/i18n/msg.js'
import { lowerQualityNeed } from '../../core/products/meshQuality.js'
import { TEXTURE_DEFAULTS } from '../../core/defaults.user.js'
import { MESH_TUNING } from '../../core/tuning.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { isSharedArray, postableCopy, transferList } from '../../core/bigArray.js'
import { withMemoryStep, budgetWithin, pageHeld, showReduced, showRefusal } from '../memory.js'
import { memoryNotice, withoutBudget } from '../../core/memLedger.js'

// The bar's share of the surface when the run textures the mesh too; the texture takes
// the rest. The two take about as long (an object of 6,000 triangles: 2.2 s and 2.0 s).
const MESH_TEXTURE_SPLIT = 0.5

export function createMeshRun({
  activeRegion,
  cancelled,
  clipToRegion,
  clouds,
  denseSummary,
  log,
  mainSparseCloud = null,
  meshSource,
  meshSources,
  reconStatus,
  save,
  textureForMesh = null,
  upsertMeshCloud,
  // As in productRuns.js: it may wait, so the run reads its inputs before it.
  withLodBuildsHeld = (step) => step(),
}) {
  // Build Mesh ▸ Auto depth's inputs for the dialog (core/products/mesh.js meshDepthBasis):
  // a strided sample of the source, clipped by the Region as generateMesh clips it, with
  // the fusion merge cell as spacing (0 for an imported cloud, whose spacing the run
  // estimates). Kept per cloud, region and spacing; null without a resident source.
  const DEPTH_SAMPLE = 200_000
  let depthBasisMemo = { key: null, value: null }
  function meshDepthInputs(sourceId) {
    const pick = sourceId != null ? meshSources.value.find((s) => s.id === sourceId) : meshSource.value
    const dense = pick ? clouds.value.find((c) => c.id === pick.id) : null
    if (!dense?.pos || !(dense.count > 0)) return null
    const region = dense.imported ? null : activeRegion()
    const spacing = dense.imported ? 0 : (denseSummary.value?.mergeCell ?? 0)
    const key = JSON.stringify([dense.id, dense.count, region, spacing])
    if (depthBasisMemo.key === key) return depthBasisMemo.value
    const pos = toRaw(dense.pos)
    const stride = Math.max(1, Math.ceil(dense.count / DEPTH_SAMPLE))
    const sample = new Float64Array(Math.ceil(dense.count / stride) * 3)
    let m = 0
    let seen = 0
    for (let i = 0; i < dense.count; i += stride) {
      seen++
      const x = pos[i * 3],
        y = pos[i * 3 + 1],
        z = pos[i * 3 + 2]
      if (region && !regionContains(region, x, y, z)) continue
      sample[m * 3] = x
      sample[m * 3 + 1] = y
      sample[m * 3 + 2] = z
      m++
    }
    const value = meshDepthBasis(sample.subarray(0, m * 3), { count: (dense.count * m) / seen, spacing })
    depthBasisMemo = { key, value }
    return value
  }

  // Mesh — screened Poisson over a dense cloud with oriented normals: `settings.sourceId`
  // when given (the modal's picker), else `meshSource` — never "the first dense cloud".
  // Sends disposable copies of the dense buffers to the worker. Keeping the
  // authoritative arrays here costs one temporary copy, but makes cancellation
  // genuinely non-destructive: terminating a worker cannot strand detached
  // source buffers. Upserts a single kind:'mesh' cloud.
  const generateMesh = (settings = {}, onProgress) =>
    withMemoryStep('mesh', settings, { source: 'Products' }, (step) =>
      runMesh(step, perStepBudget(settings), onProgress),
    )
  // A budget with the meaning it had before it covered the whole tab: the working memory of
  // one step, given whole, so nothing in it stands for what the open project holds.
  const perStepBudget = (s) => (s.ramBudgetBytes > 0 || s.memBudgetBytes > 0) && !(s.memCapacityBytes > 0)

  async function runMesh(step, perStep, onProgress) {
    const tRun = performance.now()
    // replaceMain: Mesh ▸ Replace the main mesh (where the mesh goes, not how it is built).
    // texture: Texture Mesh's run settings (Build Mesh ▸ Texture), or null for vertex
    // colours alone.
    const { sourceId, replaceMain, texture: textureAsked = null, ...given } = step.settings
    // The budget is this run's alone: the mesh's record keeps the settings without it.
    const meshSettings = withoutBudget(given)
    // The texture step inside this one keeps its allowance.
    const texture = textureAsked && { ...textureAsked, ...budgetWithin(step.settings) }
    const pick = sourceId != null ? meshSources.value.find((s) => s.id === sourceId) : meshSource.value
    const dense = pick ? clouds.value.find((c) => c.id === pick.id) : null
    if (!dense?.count) {
      log(
        sourceId != null
          ? 'Mesh: the chosen dense cloud is gone or has no normals'
          : 'Mesh: build a dense cloud (with normals) first',
        'warn',
        'Products',
      )
      return
    }
    if (!dense.nrm || dense.nrm.length < dense.count * 3) {
      log(
        'Mesh: the dense cloud has no per-point normals — build it again (Reconstruct ▸ Dense Model) or estimate them (Tools ▸ Point Cloud ▾ ▸ Estimate normals…)',
        'warn',
        'Products',
      )
      return
    }
    // The fusion merge cell is the sample spacing of the clouds fused in this project's
    // frame — the computed cloud and its edits. An imported cloud (or an edit of one)
    // has its own spacing, which the worker estimates.
    const mergeCell = dense.imported ? 0 : (denseSummary.value?.mergeCell ?? 0)
    log(
      `Mesh: source "${dense.name ?? 'Dense'}" (${dense.count.toLocaleString('en')} points` +
        `${dense.derived ? ', edited' : ''}${dense.imported ? ', imported' : ''})`,
      'info',
      'Products',
    )
    const clipped = clipToRegion(dense, 'Mesh')
    if (clipped && !clipped.count) {
      log('Mesh: no point of the source lies inside the region', 'warn', 'Products')
      return
    }
    const photos = mainSparseCloud?.value?.cameras?.size ?? 0
    return withLodBuildsHeld(() =>
      buildMesh(
        { step, perStep, tRun, dense, clipped, mergeCell, photos, meshSettings, replaceMain, texture },
        onProgress,
      ),
    )
  }

  // generateMesh's run, on the inputs it read when it was started.
  async function buildMesh(
    { step, perStep, tRun, dense, clipped, mergeCell, photos, meshSettings, replaceMain, texture },
    onProgress,
  ) {
    // A shared cloud (core/bigArray.js, past 178 M points) goes as a view of itself:
    // nothing can detach it, and a copy would be one buffer over 2 GiB.
    const posCopy = clipped ? clipped.pos : postableCopy(dense.pos)
    const colCopy = clipped ? (clipped.col ?? null) : dense.col ? postableCopy(dense.col) : null
    const nrmCopy = clipped ? clipped.nrm : postableCopy(dense.nrm)
    const input = {
      dense: { count: clipped ? clipped.count : dense.count, pos: posCopy, col: colCopy, nrm: nrmCopy },
      // Debug ▸ Flags / `set mesh.…` (stores/tuningOverrides.js).
      settings: applyTuningOverrides('mesh', { ...meshSettings, mergeCell }, (m) => log(m, 'warn', 'Products')),
    }
    // The solves get what the step has beside the input the worker is handed (a shared
    // cloud goes as a view, so it takes nothing more).
    input.settings.stepBytes = step.ramBytes
    input.settings.inputBytes = [posCopy, colCopy, nrmCopy].reduce(
      (n, a) => n + (a && !isSharedArray(a) ? a.byteLength : 0),
      0,
    )
    const transfer = [posCopy.buffer]
    if (colCopy) transfer.push(colCopy.buffer)
    transfer.push(nrmCopy.buffer)
    // The bar: the surface, then the texture, each with its share (a bar never goes back,
    // so a texture counted from 0 again would sit behind a full bar); the steps it lists:
    // the surface's (one, or the tiles') and the texture.
    const textured = !!(texture && photos && textureForMesh)
    const tiled = POOL_SIZE > 1 && meshSettings.tiles !== 'off'
    const steps = meshSteps({ tiled, textured })
    const surfaceShare = textured ? MESH_TEXTURE_SPLIT : 1
    onProgress?.(0, 1, msg('progress.label.poisson'), 0, tiled ? 'prepare' : 'surface', steps)
    const surfaceProgress = progressShare(onProgress, 0, surfaceShare, 'surface')
    reconStatus.value = 'running'
    // Fresh workers: a solve that trapped (out of a wasm heap) leaves its worker's mesh
    // module unusable, and idle workers keep their last run's garbage in the pool.
    releaseIdleWorkers()
    try {
      let mesh
      try {
        ;({ mesh } =
          POOL_SIZE > 1
            ? await meshOnPool(step, input, transfer, surfaceProgress, { perStep, tiled })
            : await workerMeshify(input, { onLog, onProgress: surfaceProgress, transfer }))
      } finally {
        // The workers of the surface go with their memory, however it ends: the solver's
        // heap (as large as the solve) and the copy of the cloud would stand beside the
        // whole texture.
        endIdleWorkers()
      }
      if (!mesh || !mesh.nVerts) {
        log(
          'Mesh: Poisson made no surface — try a lower Octree depth, or check the cloud and its normals',
          'warn',
          'Products',
        )
        reconStatus.value = 'done'
        return
      }
      // Build Mesh ▸ Texture: the photo texture baked onto this mesh before it is kept, so
      // the run makes one textured mesh. Without one (no registered photo, or the bake
      // failed) the mesh keeps its vertex colours.
      if (texture && !photos)
        log('Mesh: no texture, as no photo is registered (no sparse model): vertex colours only', 'info', 'Products')
      const baked = textured
        ? await textureMeshRun(mesh, texture, progressShare(onProgress, surfaceShare, 1 - surfaceShare, 'texture'))
        : null
      const built = upsertMeshCloud(baked ? { ...baked.mesh, summary: mesh.summary } : mesh, {
        sourceId: dense.id,
        sourceName: dense.name ?? null,
        settings: meshSettings,
        replace: !!replaceMain,
        ...(baked
          ? {
              uv: baked.mesh.uv,
              texture: baked.texture,
              textureSummary: { ...baked.summary, settings: withoutBudget(texture) },
            }
          : {}),
      })
      reconStatus.value = 'done'
      log(
        `Mesh "${built.name}": ${mesh.count.toLocaleString('en')} triangles from "${dense.name}"` +
          (baked ? `, textured on ${pluralize(baked.texture.pages.length, 'page')}` : '') +
          ` in ${((performance.now() - tRun) / 1000).toFixed(1)} s`,
        'success',
        'Products',
      )
      await save()
    } catch (err) {
      if (cancelled(err, 'Mesh')) return
      const need = lowerQualityNeed(err)
      const why = need
        ? `the surface at octree depth ${need.depth} needs more memory than the solver gets. Lower the octree ` +
          'depth, or set a Region around part of the scene'
        : (err?.message ?? err)
      log(`Mesh failed: ${why}`, 'error', 'Products')
      showRefusal(err)
      reconStatus.value = 'error'
    }
  }

  // The texture step of Build Mesh: the mesh's photo texture, or null when it keeps its
  // vertex colours (logged: no registered photo, or the bake failed). A cancel goes on up.
  async function textureMeshRun(mesh, texture, onProgress) {
    // A workflow passes only the settings it changes; the worker fills in the rest the same way.
    const t = { ...TEXTURE_DEFAULTS, ...texture }
    log(
      `Mesh: texturing from the photos (up to ${pluralize(t.maxPages, 'page')} of ${t.pageSize} px, ` +
        `at most ${t.maxScale === 1 ? 'the native photo pixels' : `${t.maxScale} × the photo pixels`})`,
      'info',
      'Products',
    )
    const n = mesh.nVerts
    try {
      return await textureForMesh(
        {
          pos: mesh.pos.slice(0, n * 3),
          idx: mesh.idx.slice(),
          col: mesh.col ? mesh.col.slice(0, n * 3) : null,
        },
        texture,
        (d, t, lbl, f) => onProgress?.(d, t, lbl, f),
      )
    } catch (err) {
      if (isAbort(err)) throw err
      showRefusal(err)
      log(
        `Mesh: texturing failed: ${err?.message ?? err}. The mesh keeps its vertex colours; ` +
          'run Tools ▸ Mesh ▸ Texture to try again',
        'warn',
        'Products',
      )
      return null
    }
  }

  // Build Mesh over the pool (workers/ops/mesh.js meshPrepare / meshTile / meshFinish):
  // worker 0 conditions the input and plans, other workers solve, one solve or the tiles,
  // and worker 0 makes the mesh of what they return. Resolves to { mesh }.
  async function meshOnPool(step, input, transfer, onProgress, { perStep, tiled }) {
    const runId = `mesh-${Date.now().toString(36)}`
    const stage = tiled ? 'prepare' : 'surface' // of all but the tiles and their join
    const prepare = (request, handOver) =>
      workerMeshPrepare(
        { ...request, runId },
        { worker: 0, onLog, onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f, stage), transfer: handOver },
      )
    let prep = await prepare(input, transfer)
    let results
    while (!results) {
      try {
        results = await solveOnPool(step, prep, onProgress, { perStep, stage })
      } catch (err) {
        // A solve that ran out of memory against its plan, with no larger solver: the mesh
        // is built one octree depth lower, which takes about a quarter.
        const need = lowerQualityNeed(err)
        if (!need || need.depth <= MESH_TUNING.autoDepthRange[0]) throw err
        const depth = need.depth - 1
        const change = msg('memory.change.meshDepth', { depth, asked: need.depth })
        showReduced(memoryNotice('mesh', change, need.needBytes, need.availableBytes), 'Products')
        prep = await prepare({ depth }, [])
      }
    }
    // The solver workers' heaps stay at their largest solve while they live: give them up
    // before worker 0 joins the tiles and colours the mesh (quarry at depth 11, 16 GB
    // budget: the join at 28–32 GB before, 6–9 GB after).
    releaseIdleWorkers({ keep: [0] })
    if (prep.share) onProgress?.(1, 1, msg('progress.label.joiningTiles'), 1 - JOIN, 'join')
    return workerMeshFinish({ runId, results }, { worker: 0, onLog })
  }
  const onLog = (m, l, c) => log(m, l, c ?? 'Products')
  // The bar's share of the join after the solves.
  const JOIN = 0.05

  // The solves of a prepared mesh, on as many workers as the step's memory holds the
  // largest of them (each a wasm heap that keeps its high-water mark), never on worker 0,
  // which holds the run. → their results, in order.
  async function solveOnPool(step, prep, onProgress, { perStep, stage }) {
    const { share, task: whole, solveBytes, heldBytes } = prep
    const tiles = share?.tiling.tiles ?? [{ samples: 0 }]
    const n = tiles.length
    const room = step.ramBytes - heldBytes
    // A step's working memory given whole does not count the open project: the workers
    // leave room for it.
    const projectBytes = perStep ? pageHeld().bytes : 0
    const spare = room - projectBytes
    const workers = Math.max(1, Math.min(POOL_SIZE - 1, n, Math.floor(spare / solveBytes)))
    step.reserve(heldBytes + workers * solveBytes)
    if (share)
      log(
        `Mesh: ${n} tiles on ${pluralize(workers, 'worker')} (a solve ≤ ${formatBytes(solveBytes)} each, memory of the ` +
          `step ${formatBytes(step.ramBytes)}, of which the input holds ${formatBytes(heldBytes)}` +
          `${projectBytes ? ` and the open project ${formatBytes(projectBytes)}` : ''})`,
        'info',
        'Products',
      )
    const done = new Float64Array(n)
    const report = (lbl) => {
      const f = done.reduce((a, b) => a + b, 0) / n
      onProgress?.(Math.round(f * n), n, lbl, (1 - JOIN) * f, share ? 'tiles' : stage)
    }
    if (share) onProgress?.(0, n, msg('progress.label.meshingTiles', { n }), 0, 'tiles')
    // Largest tiles first, so the pool does not end on one long straggler.
    const queue = tiles.map((_, i) => i).sort((a, b) => tiles[b].samples - tiles[a].samples)
    const results = new Array(n)
    const runner = async (w) => {
      while (queue.length) {
        const i = queue.shift()
        // Only this tile's samples go, handed over (core/products/mesh.js tileTask).
        const task = whole ?? tileTask(share, i)
        // One tile that fails fails the mesh: no other is started.
        results[i] = await workerMeshTile(
          { task, roomBytes: Math.floor(room / workers) },
          {
            worker: 1 + w,
            transfer: transferList(Object.values(task.input)),
            onLog,
            // The worker reports a tile's progress as its share of the whole bar.
            onProgress: (d, t, lbl, f) => {
              done[i] = Math.min(1, Math.max(0, (f ?? 0) * n - i))
              report(lbl)
            },
          },
        ).catch((err) => {
          queue.length = 0
          throw err
        })
        done[i] = 1
        if (share) report(msg('progress.label.tileDone', { i: i + 1, n }))
        // A fresh worker for the next tile: a wasm heap reused tile after tile grew
        // past the estimate (quarry at depth 11, 16 GB budget: the tab crept 13 → 19 GB
        // over 48 tiles; recycled, it peaks at 15.1 GB, for 2 % more time).
        if (queue.length) recycleWorker(1 + w)
      }
    }
    // Every worker stops before a failure goes on: what follows may need their memory.
    const ends = await Promise.allSettled(Array.from({ length: workers }, (_, w) => runner(w)))
    const failed = ends.find((e) => e.status === 'rejected')
    if (failed) throw failed.reason
    return results
  }

  return { generateMesh, meshDepthInputs }
}
