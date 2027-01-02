// Build Mesh (reconstruction/dense.js): Poisson meshing of a cloud on the worker pool,
// with the depth maps as optional extra input.
//
// Moved verbatim from the store: everything it shares comes in by name.

import { shallowRef, toRaw } from 'vue'
import { meshSteps, progressShare } from '../../core/runSteps.js'
import { meshDepthBasis, tileTask } from '../../core/products/mesh.js'
import { hasNormals, isKeptInOctree } from '../../core/lod/streamed.js'
import { regionContains } from '../../core/products/region.js'
import {
  POOL_SIZE,
  MAX_POOL_SIZE,
  SPARE_WORKER,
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
import { THREADS_FAILED, solveMemoryNeed } from '../../core/products/meshQuality.js'
import { TEXTURE_DEFAULTS } from '../../core/defaults.user.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { isSharedArray, postableCopy, transferList } from '../../core/bigArray.js'
import { withMemoryStep, budgetWithin, showRefusal, stepSettings } from '../memory.js'
import { withoutBudget } from '../../core/memLedger.js'

// The bar's share of the surface when the run textures the mesh too; the texture takes
// the rest. The fine solve takes several times the texture (blocks of 77 to 250 photos:
// 120 to 230 s and 15 to 30 s).
const MESH_TEXTURE_SPLIT = 0.85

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
  // The scene's vertical in the model's frame (an aerial survey's), or null.
  vertical = () => null,
  // As in productRuns.js: it may wait, so the run reads its inputs before it.
  withLodBuildsHeld = (step) => step(),
  // The arrays of a cloud kept in its octree, for as long as a run reads them (cloudLod.js).
  holdCloudPoints = (_, run) => run(() => (cloud) => cloud),
  extractCloudPoints = null,
}) {
  // Build Mesh ▸ Auto depth's inputs for the dialog (core/products/mesh.js meshDepthBasis):
  // a sample of the source, clipped by the Region as generateMesh clips it, with the
  // fusion merge cell as spacing (0 for an imported cloud, whose spacing the run
  // estimates). Kept per cloud, region and spacing; null where there is no sample: a cloud
  // streamed from its octree, or one kept in it until its sample has been read.
  const DEPTH_SAMPLE = 200_000
  let depthBasisMemo = { key: null, value: null }
  // The sample of a cloud kept in its octree (core/lod/streamed.js): its coarse levels,
  // read once and again when the cloud is another one.
  const keptSample = shallowRef(null) // { key, pos }
  let keptSampleWanted = null
  function sampleOfKept(cloud) {
    const key = `${cloud.id}:${cloud.createdAt}:${cloud.count}`
    if (keptSample.value?.key === key) return keptSample.value.pos
    if (extractCloudPoints && keptSampleWanted !== key) {
      keptSampleWanted = key
      extractCloudPoints(cloud, { fields: 'xyz', maxPoints: DEPTH_SAMPLE }).then(
        ({ cloud: flat }) => (keptSample.value = { key, pos: flat.pos }),
        (err) => {
          // Asked for again the next time.
          keptSampleWanted = null
          log(`Mesh: no sample of "${cloud.name}" for the dialog: ${err?.message ?? err}`, 'debug', 'Products')
        },
      )
    }
    return null
  }
  function meshDepthInputs(sourceId) {
    const pick = sourceId != null ? meshSources.value.find((s) => s.id === sourceId) : meshSource.value
    const dense = pick ? clouds.value.find((c) => c.id === pick.id) : null
    if (!(dense?.count > 0) || !(dense.pos || isKeptInOctree(dense))) return null
    const region = dense.imported ? null : activeRegion()
    const spacing = dense.imported ? 0 : (denseSummary.value?.mergeCell ?? 0)
    const key = JSON.stringify([dense.id, dense.count, region, spacing])
    if (depthBasisMemo.key === key) return depthBasisMemo.value
    const pos = dense.pos ? toRaw(dense.pos) : sampleOfKept(dense)
    if (!pos) return null
    const length = pos.length / 3
    const stride = Math.max(1, Math.ceil(length / DEPTH_SAMPLE))
    const sample = new Float64Array(Math.ceil(length / stride) * 3)
    let m = 0
    let seen = 0
    for (let i = 0; i < length; i += stride) {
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
  // `takesFree`: one solve, or a large tile, makes a better mesh than smaller ones, so each
  // may take all that is free. What only makes it faster, tiles side by side, keeps to the
  // step's working memory.
  // `heldWithin`: a budget that is one step's working memory has never been the tiles' alone.
  // The texture's it has been, so that keeps what a run of its own would get.
  // The arrays of a source kept in its octree are held from before the step takes its
  // allowance, as those of a cloud in memory are.
  const generateMesh = (settings = {}, onProgress) => {
    const source = pickSource(settings.sourceId)
    const run = (read) => {
      const { memBudgetBytes, ramBudgetBytes } = stepSettings(settings)
      const options = { source: 'Products', heldWithin: true, takesFree: true }
      return withMemoryStep('mesh', settings, options, (step) =>
        runMesh(step, { memBudgetBytes, ramBudgetBytes }, read, onProgress),
      )
    }
    // A mesh takes positions, colours and normals, no attribute.
    return holdCloudPoints(source ? [source] : [], run, { attributes: [] })
  }

  // The cloud a mesh run takes: `sourceId`'s when given, else `meshSource`.
  function pickSource(sourceId) {
    const pick = sourceId != null ? meshSources.value.find((s) => s.id === sourceId) : meshSource.value
    return pick ? (clouds.value.find((c) => c.id === pick.id) ?? null) : null
  }

  async function runMesh(step, textureBudget, read, onProgress) {
    const tRun = performance.now()
    // replaceMain: Mesh ▸ Replace the main mesh (where the mesh goes, not how it is built).
    // texture: Texture Mesh's run settings (Build Mesh ▸ Texture), or null for vertex
    // colours alone.
    const { sourceId, replaceMain, texture: textureAsked = null, ...given } = step.settings
    // The budget is this run's alone: the mesh's record keeps the settings without it.
    const meshSettings = withoutBudget(given)
    const texture = textureAsked && { ...textureAsked, ...budgetWithin(step.settings), ...textureBudget }
    const picked = pickSource(sourceId)
    if (!picked?.count) {
      log(
        sourceId != null
          ? 'Mesh: the chosen dense cloud is gone or has no normals'
          : 'Mesh: build a dense cloud (with normals) first',
        'warn',
        'Products',
      )
      return
    }
    if (!hasNormals(picked)) {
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
    const mergeCell = picked.imported ? 0 : (denseSummary.value?.mergeCell ?? 0)
    // An imported cloud's vertical is not known: it need not be in this model's frame.
    const up = picked.imported ? null : vertical()
    log(
      `Mesh: source "${picked.name ?? 'Dense'}" (${picked.count.toLocaleString('en')} points` +
        `${picked.derived ? ', edited' : ''}${picked.imported ? ', imported' : ''})`,
      'info',
      'Products',
    )
    const region = activeRegion()
    const photos = mainSparseCloud?.value?.cameras?.size ?? 0
    const dense = (await read())(picked)
    const clipped = clipToRegion(dense, 'Mesh', region)
    if (clipped && !clipped.count) {
      log('Mesh: no point of the source lies inside the region', 'warn', 'Products')
      return
    }
    return withLodBuildsHeld(() =>
      buildMesh({ step, tRun, dense, clipped, mergeCell, up, photos, meshSettings, replaceMain, texture }, onProgress),
    )
  }

  // generateMesh's run, on the inputs it read when it was started.
  async function buildMesh(
    { step, tRun, dense, clipped, mergeCell, up, photos, meshSettings, replaceMain, texture },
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
      settings: applyTuningOverrides('mesh', { ...meshSettings, mergeCell, up }, (m) => log(m, 'warn', 'Products')),
    }
    // A solve gets what is free beside the input the worker is handed (a shared cloud goes
    // as a view, so it takes nothing more).
    input.settings.stepBytes = step.freeBytes
    // Tiles run side by side in the step's working memory only (solveOnPool).
    input.settings.workingBytes = Math.min(step.ramBytes, step.freeBytes)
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
            ? await meshOnPool(step, input, transfer, surfaceProgress, { tiled })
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
      const need = solveMemoryNeed(err)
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
  async function meshOnPool(step, input, transfer, onProgress, { tiled }) {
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
        results = await solveOnPool(step, prep, onProgress, { stage })
      } catch (err) {
        // A solve that ran out of memory against its plan, and nothing larger is free: the
        // mesh is made of solves of half that size, in tiles or else at a lower octree
        // depth, which the plan says.
        const need = solveMemoryNeed(err)
        if (!need) throw err
        onLog(`Mesh: a solve needs ${formatBytes(need.needBytes)}, more than it can get: planning smaller ones`, 'warn')
        prep = await prepare({ maxSolveBytes: prep.solveBytes / 2 }, [])
      }
    }
    // The solver workers' heaps stay at their largest solve while they live: give them up
    // before worker 0 joins the tiles and colours the mesh (quarry at depth 11, 16 GB
    // budget: the join at 28–32 GB before, 6–9 GB after).
    releaseIdleWorkers({ keep: [0] })
    // The join, the simplification and the colouring, which the plan made room for.
    const finish = prep.heldBytes + (prep.finishBytes ?? 0)
    if (!step.reserve(finish)) throw step.refusal(finish, 'mesh')
    if (prep.share) onProgress?.(1, 1, msg('progress.label.joiningTiles'), 1 - JOIN, 'join')
    else if (prep.simplifyTo > 0 && results[0].solved?.nTris > prep.simplifyTo)
      onProgress?.(1, 1, msg('progress.label.simplifying'), 1 - JOIN, stage)
    return workerMeshFinish({ runId, results }, { worker: 0, onLog })
  }
  const onLog = (m, l, c) => log(m, l, c ?? 'Products')
  // The bar's share of the join after the solves.
  const JOIN = 0.05

  // The slots whose workers solve side by side: the pool's but worker 0, which holds the run.
  // On a computer of 3 or 4 threads that leaves cores idle, so one more solves there, beside
  // the pool (with fewer threads one worker makes the whole mesh). A pool the user made
  // smaller stays as it is.
  const solverSlots = () => {
    const slots = Array.from({ length: POOL_SIZE - 1 }, (_, w) => 1 + w)
    if (POOL_SIZE === MAX_POOL_SIZE && MAX_POOL_SIZE <= 3) slots.push(SPARE_WORKER)
    return slots
  }

  // The solves of a prepared mesh, side by side as far as the step's working memory holds them
  // (each a wasm heap that keeps its high-water mark, planned for its own tile), at least one,
  // never on worker 0, which holds the run. A solve that turns out to need more than was reserved for
  // it goes again once that is: fewer run beside it. → their results, in order.
  async function solveOnPool(step, prep, onProgress, { stage }) {
    const { share, task: whole, solveBytes, heldBytes, tileThreadBytes = 0 } = prep
    const tiles = share?.tiling.tiles ?? [{ bytes: solveBytes }]
    const n = tiles.length
    // A budget entered as a step's working memory can be more than the computer has free.
    const working = Math.min(step.ramBytes, step.freeBytes)
    const room = Math.max(solveBytes, working - heldBytes)
    // Where the largest has no other beside it, one follows the other.
    const slots = solverSlots()
    const most = room < 2 * solveBytes ? 1 : Math.min(slots.length, n)
    // Of the smallest, which is how many there can be at once.
    const bySize = tiles.map((t) => t.bytes).sort((a, b) => a - b)
    let workers = 0
    for (let sum = 0; workers < most && (sum += bySize[workers]) <= room;) workers++
    // A tile with no other beside it is solved on the threads, where their memory fits too.
    const alone =
      !!share && workers === 1 && tileThreadBytes > 0 && step.reserve(heldBytes + solveBytes + tileThreadBytes)
    const threadBytes = alone ? tileThreadBytes : 0
    const together =
      Math.min(
        room,
        bySize.slice(-workers).reduce((a, b) => a + b, 0),
      ) + threadBytes
    if (!step.reserve(heldBytes + together)) throw step.refusal(heldBytes + together, 'mesh')
    if (share)
      onLog(
        `Mesh: ${n} tiles on ${pluralize(workers, 'worker')} (a solve ≤ ${formatBytes(solveBytes)} each, ` +
          `${workers > 1 ? `side by side in the ${formatBytes(working)} a step works with` : `one at a time${alone ? ' on several threads' : ''}`}; ` +
          `the input holds ${formatBytes(heldBytes)})`,
        'info',
      )
    const done = new Float64Array(n)
    const report = (lbl) => {
      const f = done.reduce((a, b) => a + b, 0) / n
      onProgress?.(Math.round(f * n), n, lbl, (1 - JOIN) * f, share ? 'tiles' : stage)
    }
    if (share) onProgress?.(0, n, msg('progress.label.meshingTiles', { n }), 0, 'tiles')
    const results = new Array(n)
    const solve = async ({ i, bytes, bits, threads }, worker) => {
      // Only this tile's samples go, handed over (core/products/mesh.js tileTask). Those of
      // one solve are copied: it may have to go again.
      const task = whole ?? tileTask(share, i)
      results[i] = await workerMeshTile(
        { task, roomBytes: bytes, bits, threads },
        {
          worker,
          transfer: whole ? [] : transferList(Object.values(task.input)),
          onLog,
          // The worker reports a tile's progress as its share of the whole bar.
          onProgress: (d, t, lbl, f) => {
            done[i] = Math.min(1, Math.max(0, (f ?? 0) * n - i))
            report(lbl)
          },
        },
      )
      done[i] = 1
      if (share) report(msg('progress.label.tileDone', { i: i + 1, n }))
    }
    // Largest tiles first, so the pool does not end on one long straggler.
    const queue = tiles
      .map((t, i) => ({ i, bytes: t.bytes + threadBytes, bits: 32, threads: !share || alone }))
      .sort((a, b) => b.bytes - a.bytes)
    const idle = slots.slice(0, workers)
    const running = new Set()
    let used = 0,
      failed = null
    const start = (job) => {
      const worker = idle.shift()
      used += job.bytes
      const run = solve(job, worker)
        .catch((err) => {
          // The worker said why; a fresh one solves it on one thread, and no tile after it
          // starts the threads again: each would wait for them as long, to the same end.
          if (err.code === THREADS_FAILED) {
            for (const waiting of queue) waiting.threads = false
            return void queue.unshift({ ...job, threads: false })
          }
          const need = solveMemoryNeed(err)
          // One solve that fails fails the mesh: no other is started.
          if (!need?.bits || heldBytes + need.needBytes > step.freeBytes) return void (failed ??= err)
          queue.unshift({ ...job, bytes: Math.max(job.bytes, need.needBytes), bits: need.bits })
          onLog(
            `Mesh: ${share ? `tile ${job.i + 1}/${n}` : 'the solve'} needs ${formatBytes(need.needBytes)} on the ` +
              `${need.bits}-bit solver, more than its ${formatBytes(job.bytes)}: solving it again with that reserved`,
            'warn',
          )
        })
        .finally(() => {
          running.delete(run)
          // A fresh worker for the next solve, and nothing of this one beside it: a wasm heap
          // reused tile after tile grew past the estimate (quarry at depth 11, 16 GB budget:
          // the tab crept 13 → 19 GB over 48 tiles; recycled, it peaks at 15.1 GB, for 2 %
          // more time).
          if (queue.length || running.size) recycleWorker(worker)
          idle.push(worker)
          used -= job.bytes
        })
      running.add(run)
    }
    const fits = ({ bytes }) => !used || used + bytes <= together
    while (running.size || (queue.length && !failed)) {
      while (!failed && idle.length) {
        // The largest that fits beside the running ones.
        const next = queue.findIndex(fits)
        if (next < 0) break
        const [job] = queue.splice(next, 1)
        step.reserve(heldBytes + used + job.bytes)
        start(job)
      }
      // Every worker stops before a failure goes on: what follows may need their memory.
      await Promise.race(running)
    }
    if (failed) throw failed
    return results
  }

  return { generateMesh, meshDepthInputs }
}
