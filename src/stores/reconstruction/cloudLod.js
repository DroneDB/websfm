import { msg } from '../../core/i18n/msg.js'
import { markRaw, shallowRef, toRaw, watch } from 'vue'
import * as opfs from '../../utils/opfs.js'
import {
  buildLod as workerBuildLod,
  describeLodRange as workerDescribeLodRange,
  distributeLodRange as workerDistributeLodRange,
  splitLodChunk as workerSplitLodChunk,
  extractLod as workerExtractLod,
  readLodRun as workerReadLodRun,
  countLodRegion as workerCountLodRegion,
  exportLod as workerExportLod,
  transformLod as workerTransformLod,
  planLodEdit as workerPlanLodEdit,
  editLodTile as workerEditLodTile,
  releaseLodSource as workerReleaseLodSource,
  buildLodChunk as workerBuildLodChunk,
  finishLodPool as workerFinishLodPool,
  POOL_SIZE,
  exportPointTiles as workerExportPointTiles,
  importCopc as workerImportCopc,
  isAbort,
  runSignal,
} from '../../workers/computeClient.js'
import { readCopcNode } from '../../workers/copcNodeClient.js'
import { openCloudSource, isCopcLod, lodFileNames } from '../../core/lod/cloudSource.js'
import { READ_PIECE_BYTES } from '../../core/lod/reader.js'
import { planRuns, pointArrays, pointBytes, pointRange, putPoints, partLayout } from '../../core/lod/extract.js'
import { isKeptInOctree, positionArray, tooLargeToDrawWhole } from '../../core/lod/streamed.js'
import {
  LOD_MIN_POINTS,
  CHUNK_MAX,
  CHUNK_BYTES_PER_POINT,
  RANGE_MIN_POINTS,
  distributeShared,
} from '../../core/lod/build.js'
import { bigArrayCaps, isSharedArray, postableCopy } from '../../core/bigArray.js'
import { regionCopy } from '../../core/products/region.js'
import { EDIT_BYTES_PER_POINT, outlierLimit } from '../../core/products/cloudEdit.js'
import { clothNote, classCountsLine } from '../../core/lod/clothNote.js'
import { DEFAULT_BUDGET_BYTES } from '../../core/dense/memBudget.js'
import { pluralize } from '../../core/textFormat.js'
import { stampOf } from '../../core/products/productSet.js'
import { progressShare } from '../../core/runSteps.js'
import { holdLock } from '../../utils/heldLock.js'
import { memoryNotice, memoryRefusal } from '../../core/memLedger.js'
import { userError } from '../../core/i18n/msg.js'
import {
  freeMemory,
  holdMemory,
  registerHolder,
  releaseMemory,
  reserveFor,
  showRefusal,
  showReduced,
  stepSettings,
} from '../memory.js'
import { showToast } from '../../composables/useToasts.js'

// A neighbourhood edit of a streamed cloud (Filter, Classify ground) runs tile by tile;
// with more than one tile the tiles go to the whole pool, each worker holding one tile at
// a time (EDIT_BYTES_PER_POINT). Where the tiles meet is in the result (each has a ground
// cloth of its own), so their size does not follow the workers, one worker included: a
// budget that does not hold a tile on each runs fewer at once, and only one that does not
// hold a single tile makes them smaller, which a notice says before the start.
const MIN_TILE_POINTS = 1_000_000
const MAX_TILE_POINTS = 6_000_000
const TILED_EDITS = new Set(['filter', 'classify-ground'])
const budgetOf = (settings) => (settings.memBudgetBytes > 0 ? settings.memBudgetBytes : DEFAULT_BUDGET_BYTES)

// Level-of-detail octrees of dense clouds (dev/planning/plan-lod.md). The octree is
// built in the compute worker straight into the project's lod/ folder; the cloud keeps
// its metadata as `cloud.lod` (persisted with the cloud), the viewer reads its nodes
// on demand. An octree belongs to the cloud object it was built from: every edit makes
// a new cloud, which has none until it is built again.
//
// A COPC file (core/lod/copc.js) needs no octree of ours: it is copied into lod/ as it
// is and read in place (`lod.format === 'copc'`, the file is `lod.dataFile`).
// An octree built over the pool (buildOnPool): the bar's share of reading the source,
// then of building the chunks; joining them takes the rest. A guess: the read decodes
// or transforms every point, a chunk only sorts its own, the join copies.
const OCTREE_SHARES = [0.5, 0.4]

// The cloud whose octree a run is waiting for ({ cloudId, name, points }), or null: what
// the UI says while the run stands still.
export const lodWait = shallowRef(null)

// Holds on octree builds: while one is taken no build starts, so that none runs beside a
// step that needs the memory and the cores (DEM, orthophoto, mesh, texture), nor in the
// moment between two steps of a workflow that has such a step.
//
// One build passes a step's hold: that of the cloud the step itself reads (`reads`), which
// could not end otherwise. While that step lasts the build passes the holds taken around
// steps (`around`, a workflow's) too. Anyone else who wants an octree (an export) waits
// until the step has ended. Steps run one at a time, so no two of them wait for each other.
const holds = shallowRef([]) // { reads: cloud id | null, around, stop }
function takeHold({ reads = null, around = false, stop = false }) {
  const hold = { reads, around, stop }
  holds.value = [...holds.value, hold]
  return () => {
    holds.value = holds.value.filter((h) => h !== hold)
  }
}
function held(id) {
  const read = holds.value.some((h) => !h.around && h.reads === id)
  return holds.value.some((h) => (h.around ? !read : h.reads !== id))
}
/**
 * Take a hold on octree builds around several steps; → the function that lets it go.
 * `stop`: a build that runs is stopped too, and starts again afterwards; else it goes on
 * until a step stops it.
 */
export const holdLodBuilds = ({ stop = false } = {}) => takeHold({ around: true, stop })

// Holds on the arrays of the clouds: while a view works on points by their place in them
// (a selection being drawn), no cloud lets its arrays go into its octree. Builds go on.
const arrayHolds = shallowRef(0)
/** Take such a hold; → the function that lets it go. */
export function holdCloudArrays() {
  arrayHolds.value++
  let holding = true
  return () => {
    if (holding) arrayHolds.value--
    holding = false
  }
}

// `promise`, or the running run's Cancel (an AbortError) if that comes first: for a run
// that waits for work which is not its own, and so goes on after the Cancel.
function untilCancelled(promise, signal = runSignal()) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) return cancel()
    signal.addEventListener('abort', cancel, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// The pieces of its data file that a whole read of an octree (readCloudPoints) holds at once.
// `pieceBytes`, what each worker takes in one read: its share of `room`, what a budget leaves
// beside the arrays read, at most READ_PIECE_BYTES; 0: node by node, one node at a time.
// `bytes`, all of them together: never more than the file.
export function readPieces(lod, room) {
  const pieceBytes = Math.max(0, Math.min(READ_PIECE_BYTES, Math.floor(room / POOL_SIZE)))
  return { pieceBytes, bytes: Math.min(POOL_SIZE * pieceBytes, lod.dataBytes ?? Infinity) }
}

export function createCloudLod({
  clouds,
  log,
  save,
  projectId,
  makeCloudId,
  selectedCloudId,
  projectCrs = () => null,
  heldLodFiles = () => [],
}) {
  // Octree names being written, kept by pruning; each holds the Web Lock of its name
  // (opfs.lodBuildLock) while it does, so another tab's prune leaves its temporary files alone.
  const building = new Map() // name → release
  const startBuilding = (name) => building.set(name, holdLock(opfs.lodBuildLock(name)))
  const endBuilding = (name) => {
    building.get(name)?.()
    building.delete(name)
  }

  const waiting = new Set() // { id, resume }: builds a hold keeps from starting
  // The builds going on: { cloud, stop (its AbortController), done }.
  const attempts = new Set()
  // A cloud replaced or removed: nothing reads the octree of its build. The one that
  // replaces it may have its id (Dense Cloud ▸ Replace), so an id does not tell them apart.
  const gone = (attempt) => !clouds.value.includes(attempt.cloud)
  watch(
    () => [...clouds.value],
    () => {
      for (const attempt of attempts) if (gone(attempt)) attempt.stop.abort()
    },
  )
  watch(
    holds,
    (now, before) => {
      if (now.some((h) => h.stop && !before.includes(h)))
        for (const attempt of attempts) if (held(attempt.cloud.id) || gone(attempt)) attempt.stop.abort()
      for (const w of waiting)
        if (!held(w.id)) {
          waiting.delete(w)
          w.resume()
        }
    },
    { flush: 'sync' },
  )
  // A promise of the moment the cloud's build may start, or null when it may now.
  const mayStart = (id) => (held(id) ? new Promise((resume) => waiting.add({ id, resume })) : null)

  // The same for a caller that builds an octree itself (3D Tiles of a cloud without one):
  // null when it may now, else a promise of the moment no hold is left.
  const whenLodMayBuild = (id) =>
    held(id)
      ? (async () => {
          for (let wait; (wait = mayStart(id));) await wait
        })()
      : null

  // Runs `step` with no octree build beside it: a build that runs is stopped first, its
  // files removed, and starts again once no hold is left, as one that did not start. A
  // Cancel meanwhile throws, and the step does not start.
  // `reads`: the id of the cloud whose octree the step reads, whose build goes on. A step
  // that may wait for an octree (octreeFor) must name it: any other build waits for the step.
  async function withLodBuildsHeld(step, { reads = null } = {}) {
    const release = takeHold({ reads, stop: true })
    try {
      const stopping = [...attempts].filter((a) => a.stop.signal.aborted).map((a) => a.done)
      if (stopping.length) await untilCancelled(Promise.all(stopping))
      return await step()
    } finally {
      release()
    }
  }

  // The octree files this tab has a use for.
  function keptLodFiles() {
    const keep = new Set()
    for (const c of clouds.value) if (c.lod) for (const f of lodFileNames(c.lod)) keep.add(f)
    // Octrees an undo step can bring back (cloudEdits.js).
    for (const f of heldLodFiles()) keep.add(f)
    for (const name of building.keys()) {
      keep.add(`${name}.lod`)
      keep.add(`${name}.hier`)
      keep.add(`${name}.copc.laz`)
    }
    return keep
  }
  async function prune() {
    const pid = projectId()
    if (!pid) return 0
    return opfs.pruneLodFiles(pid, keptLodFiles, { building: building.size > 0 })
  }

  // A dense cloud WebSfM made (computed, or edited, classified or merged from computed
  // ones) is kept in its octree alone once that holds its points, normals included: its
  // arrays are let go, and what needs them reads them for as long as it runs
  // (withCloudPoints). So a product is made from the same points however long ago the
  // cloud was: never from the arrays it was made with. An import keeps its arrays, and so
  // does a cloud whose positions are doubles, which the octree would round: what is made
  // from an import (a merge with one too), and a cloud transformed or aligned, which may
  // be in the coordinates of a reference system.
  const toBeKept = (c) =>
    c.kind === 'dense' && !c.imported && !!c.pos && !(c.pos instanceof Float64Array) && c.count > 0 && !!projectId()

  const octreeHolds = (c) =>
    !!c.lod &&
    !isCopcLod(c.lod) &&
    c.lod.points === c.count &&
    c.lod.cloudCreatedAt === (c.createdAt ?? null) &&
    (!c.nrm || !!c.lod.layout?.normals) &&
    Object.keys(c.attributes ?? {}).every((name) => c.lod.layout.attributes.some((a) => a.name === name))

  function release(cloud) {
    cloud.pos = null
    cloud.col = null
    delete cloud.nrm
    delete cloud.attributes
    cloud.keptInOctree = true
  }
  // The clouds whose octree was built while a view held the arrays: only those let them
  // go later, their files just written (one of an earlier session is not taken on trust).
  const waitingToLetGo = new WeakSet() // the records
  // The cloud's octree takes the place of its arrays now, or once no view holds them. One
  // too large to be drawn whole is not held: nothing is drawn on its arrays, and it can be
  // selected only on its octree once they are gone. → whether it did now
  function letGoOfArrays(cloud) {
    if (!toBeKept(cloud) || !octreeHolds(cloud)) return false
    if (arrayHolds.value && !tooLargeToDrawWhole(cloud)) {
      waitingToLetGo.add(toRaw(cloud))
      return false
    }
    release(cloud)
    return true
  }
  watch(arrayHolds, (holding) => {
    if (holding) return
    const waited = clouds.value.filter((c) => waitingToLetGo.delete(toRaw(c)))
    if (waited.map(letGoOfArrays).includes(true)) save()
  })

  // → whether the cloud is now kept in its octree: its octree built, or waited for, and its
  // arrays let go. It keeps them where no octree can be had (no saved project, a build that
  // failed). The files are written first, then the saved model names them, and only then
  // are the flat files of an earlier save removed: nothing is lost where this stops.
  async function keepInOctree(cloudId, onProgress) {
    // The list's own record: what is let go of through it is seen by the views.
    const cloud = clouds.value.find((c) => c.id === cloudId)
    if (!cloud || !toBeKept(cloud) || unbuildable.has(cloud)) return !!cloud && isKeptInOctree(cloud)
    await withLodBuildsHeld(() => untilCancelled(buildCloudLod(cloud.id, onProgress)), { reads: cloud.id })
    return isKeptInOctree(cloud)
  }

  // The octree's files: { data, hierarchy (null for a COPC file) }.
  async function lodFiles(pid, lod) {
    const [data, hierarchy] = await Promise.all([
      opfs.loadLodFile(pid, lod.dataFile),
      lod.hierarchyFile ? opfs.loadLodFile(pid, lod.hierarchyFile) : null,
    ])
    return { data, hierarchy }
  }

  // An octree written for a project that is no longer the open one (closed or switched
  // while the worker ran): no cloud of that project names it, so its files go now
  // rather than at that project's next open.
  async function discard(dir, meta) {
    for (const f of lodFileNames(meta)) await dir.removeEntry(f).catch(() => {})
  }

  // Each item's job on a worker of the pool, one at a time each; the results in the items'
  // order. `admits(item, running)`: whether it may start beside the running ones (one
  // always runs). `round(running)`: after each round of starts. Every job started has
  // ended before this returns or throws, and none starts after a failure or `signal`.
  async function onPool(items, job, { signal, admits = () => true, round = () => {} } = {}) {
    const results = new Array(items.length)
    const idle = Array.from({ length: Math.min(POOL_SIZE, items.length) }, (_, w) => w)
    const jobs = new Set(),
      running = new Set()
    let next = 0,
      failure = null
    async function run(index, worker) {
      try {
        results[index] = await job(items[index], index, worker)
      } catch (err) {
        failure ??= { err }
      } finally {
        running.delete(items[index])
        idle.push(worker)
      }
    }
    const start = () => {
      while (!failure && !signal?.aborted && next < items.length && idle.length) {
        if (jobs.size && !admits(items[next], running)) break
        running.add(items[next])
        const one = run(next++, idle.shift()).then(() => jobs.delete(one))
        jobs.add(one)
      }
      round(running)
    }
    for (start(); jobs.size; start()) await Promise.race(jobs)
    if (failure) throw failure.err
    signal?.throwIfAborted()
    return results
  }

  // A resident cloud's points sorted into chunks over the pool, each worker a range of
  // them (`source(from, to)`: what it is handed). → as a pooled buildLod's answer
  async function distributeOnPool(source, count, { tmpDir, name, signal }, onProgress) {
    const n = Math.min(POOL_SIZE, Math.floor(count / RANGE_MIN_POINTS))
    const ranges = Array.from({ length: n }, (_, i) => ({
      from: Math.floor((i * count) / n),
      to: Math.floor(((i + 1) * count) / n),
    }))
    const done = new Array(n).fill(0)
    // What each range's worker is handed, made once: a copy, where the cloud's memory is
    // not shared, goes to the first job, comes back with its answer and goes to the sort.
    const handed = new Map() // range → it
    const arraysOf = (cloud) => [cloud.pos, cloud.col, cloud.nrm, ...Object.values(cloud.attributes)]
    const state = await distributeShared(ranges, {
      each: (items, job) => onPool(items, job, { signal }),
      describe: async (range, worker) => {
        const cloud = source(range.from, range.to)
        // (`tmpDir`, `name`: what watches the build tells it by, tests/bench/probe.js.)
        const { cloud: back, ...described } = await workerDescribeLodRange(
          { cloud, tmpDir, name },
          { transfer: arraysOf(cloud), worker, background: true, signal },
        )
        handed.set(range, back)
        return described
      },
      distribute: (range, frame, suffix, worker) => {
        const cloud = handed.get(range)
        handed.delete(range)
        const i = ranges.indexOf(range)
        return workerDistributeLodRange(
          { cloud, frame, tmpDir, suffix },
          {
            onProgress: (d, t, label) => {
              done[i] = d
              const all = done.reduce((a, b) => a + b, 0)
              onProgress?.(all, count, label, all / count)
            },
            transfer: arraysOf(cloud),
            worker,
            background: true,
            signal,
          },
        )
      },
      split: (chunk, frame, worker) =>
        workerSplitLodChunk({ chunk, frame, tmpDir }, { worker, background: true, signal }),
    })
    return { pooled: state }
  }

  // An octree build over the pool: the points sorted into chunks (a resident cloud over
  // the pool too, distributeOnPool; else one worker, one pass over the source), then each
  // chunk's subtree on any worker, one chunk at a time each. The chunks are the same on
  // any pool and budget (core/lod/build.js CHUNK_MAX); the budget decides how many are
  // built at once. `first(pool)` runs the op that reads the source
  // (buildLod or transformLod, with `pool` when the pool has more than one worker); when
  // it comes back with chunks, every worker builds the next one until none is left, and
  // one worker joins them into the data file. `report`: the log line's kind, as the op
  // writes it (workers/ops/lod.js reportOctree). `background`: a Cancel of whatever run
  // goes on beside it leaves it alone (computeClient.js). `signal`: stops the build, which
  // then throws; it starts no further chunk, and its jobs are given up (computeClient.js).
  // → the octree's metadata
  //
  // Memory: `sourceBytes` for the points handed to the worker, and each chunk being built.
  // Before each chunk it looks at what it may take: `budgetBytes` inside a step, else what
  // the budget leaves free now (stores/memory.js), which a step that starts makes less. It
  // then goes on with fewer workers, one at least, so it holds up no step.
  //
  // The three parts each count from 0 and the bar never goes back, so each fills its
  // share of `onProgress`: the read, the chunks, the join (OCTREE_SHARES, a guess from
  // the read being the longest). `first(pool, report)` reports through `report`.
  async function buildOnPool(first, opts, onProgress) {
    const tag = `octree:${opts.name}`
    const inStep = opts.budgetBytes > 0
    const memory = {
      room: () => (inStep ? opts.budgetBytes : freeMemory(tag)) - (opts.sourceBytes ?? 0),
      hold(points) {
        const bytes = (opts.sourceBytes ?? 0) + points * CHUNK_BYTES_PER_POINT
        if (inStep) reserveFor({ step: 'classify', bytes })
        else holdMemory(tag, { bytes }, { yields: true })
      },
    }
    try {
      memory.hold(CHUNK_MAX)
      return await (POOL_SIZE < 2 ? first(null, onProgress) : buildChunksOnPool(first, opts, memory, onProgress))
    } finally {
      if (!inStep) releaseMemory(tag)
    }
  }
  async function buildChunksOnPool(first, { dir, name, report, background, signal }, memory, onProgress) {
    const startedAt = Date.now()
    const tmpDir = `build-${name}`
    const [readShare, chunkShare] = OCTREE_SHARES
    const r = await first({ tmpDir }, progressShare(onProgress, 0, readShare))
    if (!r?.pooled) return r
    const chunkBar = progressShare(onProgress, readShare, chunkShare)
    const joinBar = progressShare(onProgress, readShare + chunkShare, 1 - readShare - chunkShare)
    const { chunks, ...state } = r.pooled
    const total = chunks.reduce((a, c) => a + c.count, 0)
    const pointsOfAll = (running) => [...running].reduce((a, c) => a + c.count, 0)
    let built = 0,
      workers = 0 // the most at once
    const parts = await onPool(
      chunks,
      async (chunk, index, worker) => {
        const part = await workerBuildLodChunk({ tmpDir, state, chunk, index }, { worker, background, signal })
        built += chunk.count
        chunkBar(built, total, msg('progress.label.buildingOctree'), built / total)
        return { index, ...part }
      },
      {
        signal,
        admits: (chunk, running) => (pointsOfAll(running) + chunk.count) * CHUNK_BYTES_PER_POINT <= memory.room(),
        round: (running) => {
          workers = Math.max(workers, running.size)
          memory.hold(pointsOfAll(running))
        },
      },
    )
    signal?.throwIfAborted()
    memory.hold(CHUNK_MAX)
    return workerFinishLodPool(
      { tmpDir, state, parts, dir, name, extra: r.extra, report: { ...report, startedAt, workers } },
      {
        onLog: (m, l, c) => log(m, l, c ?? 'Products'),
        onProgress: (d, t, lbl, f) => joinBar(d, t, lbl, f),
        background,
        signal,
      },
    )
  }

  // → the cloud's new `lod` metadata, or null (refused, failed). A second call while the
  // cloud's build runs (an export waiting for the background build) shares that build,
  // and hears its progress from then on.
  // It belongs to the cloud, not to the run that asked for it or waits for it, so it is
  // background work: a Cancel ends the wait (untilCancelled), not the build. Only a build
  // that shares a worker with a job of the cancelled run goes down with that worker; the
  // cloud still needs its octree, so that one starts over. So does one a hold stopped,
  // once the hold lets it (holdLodBuilds); until then the promise stays open.
  const inflight = new WeakMap() // cloud → { run, listeners }
  // The clouds whose arrays an octree could not take the place of: they keep them, and no
  // step tries again for itself.
  const unbuildable = new WeakSet()
  function buildCloudLod(cloudId, onProgress) {
    const cloud = clouds.value.find((c) => c.id === cloudId)
    if (!cloud) return Promise.resolve(null)
    const running = inflight.get(cloud)
    if (running) {
      if (onProgress) running.listeners.add(onProgress)
      return running.run
    }
    const listeners = new Set(onProgress ? [onProgress] : [])
    const report = (...args) => {
      for (const listener of listeners) listener(...args)
    }
    const run = (async () => {
      for (;;) {
        // Replaced or removed while it waited or was built.
        if (!clouds.value.includes(cloud)) return null
        const wait = mayStart(cloudId)
        if (wait) {
          await wait
          continue
        }
        const built = await buildCloudLodNow(cloud, report)
        if (built !== CANCELLED && built !== STOPPED) return built
      }
    })().finally(() => inflight.delete(cloud))
    inflight.set(cloud, { run, listeners })
    return run
  }
  const CANCELLED = Symbol('build ended with its worker')
  const STOPPED = Symbol('build stopped by a hold')
  async function buildCloudLodNow(cloud, onProgress) {
    const pid = projectId()
    if (cloud.kind !== 'dense' || !cloud.count || !pid) return null
    // Without its arrays the cloud is in its octree already.
    if (!cloud.pos) return cloud.lod ?? null
    const name = `${cloud.id}-${Date.now().toString(36)}`
    // What the worker is handed: copies it may keep, or, of a shared cloud (core/bigArray.js),
    // views, which take nothing more.
    const own = Object.entries(cloud.attributes ?? {})
    const sourceBytes = [
      [cloud.pos, 3 * cloud.count],
      [cloud.col, 3 * cloud.count],
      [cloud.nrm, 3 * cloud.count],
      ...own.map(([, a]) => [a, cloud.count]),
    ].reduce((sum, [a, n]) => sum + (a && !isSharedArray(a) ? a.subarray(0, n).byteLength : 0), 0)
    const source = (from = 0, to = cloud.count) => {
      const part = (a, width = 3) => (a ? postableCopy(from ? a.subarray(width * from) : a, width * (to - from)) : null)
      return {
        count: to - from,
        pos: part(cloud.pos),
        col: part(cloud.col),
        nrm: part(cloud.nrm),
        attributes: Object.fromEntries(own.map(([k, a]) => [k, part(a, 1)])),
      }
    }
    const stop = new AbortController()
    let finished
    const attempt = { cloud, stop, done: new Promise((resolve) => (finished = resolve)) }
    attempts.add(attempt)
    let stopped = false
    startBuilding(name)
    try {
      const dir = await opfs.lodDir(pid)
      const meta = await buildOnPool(
        async (pool, report) => {
          // Not before the build goes on: a build that starts between two steps is often
          // stopped by the second one before its worker has any work.
          stop.signal.throwIfAborted()
          if (pool && cloud.count >= 2 * RANGE_MIN_POINTS)
            return distributeOnPool(source, cloud.count, { ...pool, name, signal: stop.signal }, report)
          const points = source()
          return workerBuildLod(
            { cloud: points, dir, name, pool },
            {
              onLog: (m, l, c) => log(m, l, c ?? 'Products'),
              onProgress: (d, t, lbl, f) => report?.(d, t, lbl, f),
              transfer: [points.pos, points.col, points.nrm, ...Object.values(points.attributes)],
              background: true,
              signal: stop.signal,
            },
          )
        },
        { dir, name, report: { kind: 'build' }, background: true, signal: stop.signal, sourceBytes },
        onProgress,
      )
      // The cloud may have been replaced or removed meanwhile, or its project closed:
      // then the files go.
      if (projectId() !== pid || gone(attempt)) {
        await discard(dir, meta)
        return null
      }
      // Stamped with the generation it was built from: a reopen keeps it only for the
      // same points (cloudSerde.js), as an edit renews `createdAt`.
      cloud.lod = markRaw({ ...meta, cloudCreatedAt: cloud.createdAt ?? null })
      // Only an octree that holds all the cloud has takes its place.
      if (toBeKept(cloud)) {
        if (octreeHolds(cloud)) letGoOfArrays(cloud)
        else unbuildable.add(cloud)
      }
      await save()
      return meta
    } catch (err) {
      stopped = stop.signal.aborted
      if (stopped && gone(attempt)) return null
      if (stopped) {
        log(
          `Level of detail: the octree of "${cloud.name}" stopped for a processing step; it is built again afterwards`,
          'info',
          'Products',
        )
        return STOPPED
      }
      if (isAbort(err) && projectId() === pid && clouds.value.includes(cloud)) return CANCELLED
      // Where the cloud keeps its arrays, what was asked for goes on with them.
      const level = toBeKept(cloud) ? 'warn' : 'error'
      if (toBeKept(cloud)) unbuildable.add(cloud)
      log(`Level of detail failed: ${err?.message ?? err}`, level, 'Products')
      return null
    } finally {
      if (stopped) await opfs.removeLodBuildFiles(pid, name).catch(() => {})
      endBuilding(name)
      await prune().catch(() => {})
      attempts.delete(attempt)
      finished()
    }
  }

  // A LAS/LAZ too large to hold in memory, imported straight into an octree (a
  // *streamed* cloud, core/lod/streamed.js): the file is read in batches in the worker
  // and never held whole, here or there. → the new cloud, or null.
  async function importStreamedCloud(file, onProgress) {
    const pid = projectId()
    if (!pid) {
      log(
        `Cloud import: ${file.name} is too large to hold in memory, and streaming it needs a saved project`,
        'error',
        'Import',
      )
      return null
    }
    const id = makeCloudId()
    const name = `${id}-${Date.now().toString(36)}`
    startBuilding(name)
    try {
      const dir = await opfs.lodDir(pid)
      log(
        `Cloud import: ${file.name} is too large to hold in memory — streaming it into a level-of-detail octree`,
        'info',
        'Import',
      )
      const meta = await buildOnPool(
        (pool, report) =>
          workerBuildLod(
            { file, dir, name, pool },
            {
              onLog: (m, l, c) => log(m, l, c ?? 'Products'),
              onProgress: (d, t, lbl, f) => report?.(d, t, lbl, f),
            },
          ),
        { dir, name, report: { kind: 'import' } },
        onProgress,
      )
      if (projectId() !== pid) {
        await discard(dir, meta)
        log(`Cloud import: ${file.name} was not added — its project was closed while it streamed`, 'warn', 'Import')
        return null
      }
      const cloud = {
        id,
        name: `Imported (${file.name})`,
        kind: 'dense',
        createdAt: Date.now(),
        imported: true,
        cameras: markRaw(new Map()),
        count: meta.points,
        pos: null,
        col: null,
        lod: markRaw(meta),
        // A survey without colour reads best by height (a single colour shows no relief).
        ...(meta.layout.colour ? {} : { style: { field: 'elevation' } }),
      }
      clouds.value.push(cloud)
      selectedCloudId.value = cloud.id
      log(
        `Cloud import: added "${cloud.name}" — ${meta.points.toLocaleString('en')} points, streamed` +
          `${meta.layout.colour ? ', colour' : ''}`,
        'success',
        'Import',
      )
      await save()
      return cloud
    } catch (err) {
      return importFailed(file, err)
    } finally {
      endBuilding(name)
      await prune().catch(() => {})
    }
  }

  // Cancel ended it, or it failed, which the user is told.
  function importFailed(file, err) {
    if (isAbort(err)) {
      log(`Cloud import of ${file.name} cancelled`, 'info', 'Import')
      return null
    }
    const detail = String(err?.message ?? err)
    log(`Cloud import of ${file.name} failed: ${detail}`, 'error', 'Import')
    showToast(msg('toast.readFailed', { what: msg('toast.read.cloud') }), {
      detail: `${file.name}: ${detail}`,
      kind: 'error',
      ms: 6000,
    })
    return null
  }

  // A COPC file (core/lod/copc.js) imported as it is: it already is a level-of-detail
  // octree, so it is copied into the project's lod/ folder and read in place, never
  // decoded whole and never rebuilt. A streamed cloud like the others: drawn, cropped,
  // gridded, edited and exported through its octree. → the new cloud, or null.
  async function importCopcCloud(file, onProgress) {
    const pid = projectId()
    if (!pid) {
      log(`Cloud import: reading ${file.name} in place (COPC) needs a saved project`, 'error', 'Import')
      return null
    }
    const id = makeCloudId()
    const name = `${id}-${Date.now().toString(36)}`
    startBuilding(name)
    try {
      const dir = await opfs.lodDir(pid)
      log(`Cloud import: ${file.name} is a COPC file — reading its octree in place`, 'info', 'Import')
      const meta = await workerImportCopc(
        { file, dir, name },
        { onLog: (m, l, c) => log(m, l, c ?? 'Products'), onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f) },
      )
      if (projectId() !== pid) {
        await discard(dir, meta)
        log(`Cloud import: ${file.name} was not added — its project was closed while it was copied`, 'warn', 'Import')
        return null
      }
      // Coordinates land as they are (no reprojection, as for every cloud import): say so
      // when the file's CRS is not the project's. A project still in its default
      // (geographic) CRS has not chosen one yet: a hint, not a warning.
      const crs = meta.file?.crs,
        project = projectCrs()
      if (crs && project && project !== 'local' && crs !== project) {
        const unset = project === 'EPSG:4326'
        log(
          `Cloud import: ${file.name} is in ${crs}, the project in ${project} — its coordinates are used as they are, not reprojected` +
            (unset ? `; set the project CRS to ${crs} to georeference the model into them` : ''),
          unset ? 'info' : 'warn',
          'Import',
        )
      }
      const cloud = {
        id,
        name: `Imported (${file.name})`,
        kind: 'dense',
        createdAt: Date.now(),
        imported: true,
        cameras: markRaw(new Map()),
        count: meta.points,
        pos: null,
        col: null,
        lod: markRaw(meta),
        ...(meta.layout.colour ? {} : { style: { field: 'elevation' } }),
      }
      clouds.value.push(cloud)
      selectedCloudId.value = cloud.id
      log(
        `Cloud import: added "${cloud.name}" — ${meta.points.toLocaleString('en')} points, read in place (COPC)` +
          `${meta.layout.colour ? ', colour' : ''}`,
        'success',
        'Import',
      )
      await save()
      return cloud
    } catch (err) {
      return importFailed(file, err)
    } finally {
      endBuilding(name)
      await prune().catch(() => {})
    }
  }

  // A source over the cloud's octree (core/lod/cloudSource.js: ours or a COPC file), or
  // null when it has none or its files are gone.
  async function openCloudLod(cloud) {
    const pid = projectId()
    if (!cloud?.lod || !pid) return null
    try {
      const lod = cloud.lod
      const { data, hierarchy } = await lodFiles(pid, lod)
      // A COPC node is a LASzip chunk: decoded in its own worker; the hierarchy pages
      // below the root are read as the view reaches them.
      return await openCloudSource(
        lod,
        { data, hierarchy },
        isCopcLod(lod) ? { readNode: (node, as) => readCopcNode(data, node, lod, as), hierarchy: 'lazy' } : {},
      )
    } catch (err) {
      // A cloud whose points are in memory does not need its octree: drop the
      // unreadable one (a new object, so the viewer draws it whole and the
      // background build makes a fresh octree). A streamed cloud has nothing else.
      const idx = projectId() === pid ? clouds.value.findIndex((c) => c === cloud || c.id === cloud.id) : -1
      if (idx >= 0 && clouds.value[idx].pos && clouds.value[idx].lod === cloud.lod) {
        const { lod: _lod, ...rest } = clouds.value[idx]
        clouds.value.splice(idx, 1, rest)
        log(
          `Level of detail: the octree of "${cloud.name}" could not be read (${err?.message ?? err}); drawing it whole and building it again`,
          'warn',
          'Products',
        )
      }
      return null
    }
  }

  // In the background, one at a time and once per cloud object (a failed build is not
  // retried until it changes): every dense cloud to be kept in its octree is (a new one's
  // dense step does it itself; an opened or imported project's come here), and every other
  // of LOD_MIN_POINTS or more gets an octree to be drawn and read through.
  const attempted = new WeakSet()
  let running = false
  async function buildMissing() {
    if (running || !projectId()) return
    running = true
    try {
      for (;;) {
        const next = clouds.value.find((c) => needsOctree(c) && !attempted.has(c))
        if (!next) break
        // Held: it has not been tried yet, so it is looked for again afterwards.
        const wait = mayStart(next.id)
        if (wait) {
          await wait
          continue
        }
        attempted.add(next)
        log(
          `Level of detail: building the octree of "${next.name}" (${next.count.toLocaleString('en')} points)…`,
          'info',
          'Products',
        )
        await buildCloudLod(next.id)
      }
    } finally {
      running = false
    }
  }
  // A big cloud, to be drawn; and a computed one of any size that still has its arrays, to
  // be kept in its octree: one whose build was cut off or failed in an earlier session, or
  // whose project closed while a view held them. The octree such a cloud came with is not
  // taken on trust: it gets a new one.
  const needsOctree = (c) => {
    if (c.kind !== 'dense' || !c.pos) return false
    const toKeep = toBeKept(c) && !unbuildable.has(c)
    if (c.lod) return toKeep && !waitingToLetGo.has(toRaw(c))
    return toKeep || c.count >= LOD_MIN_POINTS
  }
  watch(
    () => clouds.value.map((c) => (c.lod ? null : c.count)),
    () => {
      buildMissing()
    },
  )

  // The octree a step reads: the cloud's, else the one of the build running in the
  // background (or one started now), waited for. Null when none can be built. A Cancel
  // during the wait throws, and the build goes on.
  async function octreeFor(cloud, onProgress) {
    if (cloud?.lod || !cloud?.id || !projectId()) return cloud?.lod ?? null
    lodWait.value = { cloudId: cloud.id, name: cloud.name, points: cloud.count }
    log(`Level of detail: waiting for the octree of "${cloud.name}"`, 'info', 'Products')
    onProgress?.(0, 1, msg('progress.label.buildingOctree'), 0)
    try {
      await untilCancelled(buildCloudLod(cloud.id))
    } finally {
      lodWait.value = null
    }
    return cloud.lod ?? null
  }

  // Points of a cloud's octree into memory (core/lod/extract.js), for a tool that
  // needs resident points: a box, a point budget (met by stopping at a level, so the
  // cloud is thinned evenly), a spacing that is fine enough, LAS classes.
  // → { cloud: { count, pos, col?, attributes }, plan: { level, deepest, spacing, complete } }
  async function extractCloudPoints(cloud, opts = {}, onProgress) {
    const pid = projectId()
    const octree = await octreeFor(cloud, onProgress)
    if (!octree || !pid) throw new Error('the cloud has no octree')
    const { data, hierarchy } = await lodFiles(pid, octree)
    return workerExtractLod(
      { lod: JSON.parse(JSON.stringify(octree)), data, hierarchy, ...opts },
      { onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f) },
    )
  }

  // The points of a cloud inside the box `region`, by class, from its octree
  // (regionClassCounts): what the export dialog says of a cloud without its arrays.
  async function countRegion(cloud, region) {
    const pid = projectId()
    if (!cloud.lod || !pid) throw new Error('the cloud has no octree')
    const lod = JSON.parse(JSON.stringify(cloud.lod))
    const { data, hierarchy } = await lodFiles(pid, lod)
    return workerCountLodRegion({ lod, data, hierarchy, region: regionCopy(region) })
  }

  // What the reads going on take, held on the page like the project's own arrays from
  // before they are allocated until their run has ended.
  const reading = new Set() // { bytes, pool }
  registerHolder('octreePoints', () =>
    [...reading].reduce((sum, r) => ({ bytes: sum.bytes + r.bytes, pool: sum.pool + r.pool }), { bytes: 0, pool: 0 }),
  )

  function holdBytes(bytes, pool) {
    const held = { bytes, pool }
    reading.add(held)
    return () => reading.delete(held)
  }

  // Holds `bytes` of arrays about to be made before a step, refused where they do not fit
  // beside what the tab holds; → { release: lets them go, room: what the budget leaves beside
  // them }. Shared arrays are outside the tab's ArrayBuffer pool.
  function reserveRead(bytes) {
    const { memBudgetBytes, ramBudgetBytes } = stepSettings()
    const shared = bigArrayCaps().shared
    const available = shared ? ramBudgetBytes : memBudgetBytes
    if (bytes > available) throw userError(memoryRefusal('points', bytes, available, 'budget'))
    return { release: holdBytes(bytes, shared ? 0 : bytes), room: available - bytes }
  }

  // Every point of a cloud's octree in memory, in the order of its nodes, read on the
  // pool: each worker a run of nodes into its part of the same shared arrays (copied in
  // by this thread where an array is not shared). `want` as for holdCloudPoints.
  // `pieceBytes`: of readPieces. → { count, pos, col, nrm, attributes }
  async function readCloudPoints(cloud, want, pieceBytes) {
    const pid = projectId()
    if (!cloud.lod || !pid) throw new Error('the cloud has no octree')
    const lod = JSON.parse(JSON.stringify(cloud.lod))
    const { data, hierarchy } = await lodFiles(pid, lod)
    const source = await openCloudSource(lod, { data, hierarchy })
    const runs = planRuns([...source.nodes.values()], POOL_SIZE)
    source.close()
    const Pos = positionsOf(cloud, want)
    const count = runs.reduce((n, r) => n + r.count, 0)
    const layout = partLayout(lod.layout, want)
    const points = pointArrays(layout, count, Pos)
    // A plain array posted to a worker is a copy: all of them shared, or none written there.
    const arrays = [points.pos, points.col, points.nrm, ...Object.values(points.attributes)]
    const shared = arrays.every((a) => !a || isSharedArray(a))
    const wide = Pos === Float64Array
    // Every run ends before an error goes on: none still writes into the arrays.
    const done = await Promise.allSettled(
      runs.map(async (run, worker) => {
        const into = shared ? points : null
        const input = { lod, data, hierarchy, run, into, wide, layout, pieceBytes }
        const part = await workerReadLodRun(input, { worker })
        if (!shared)
          for (const node of run.nodes)
            putPoints(points, pointRange(part, { at: node.own, count: node.count }), node.at)
      }),
    )
    const failed = done.find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    return points
  }

  const positionsOf = (cloud, { wide }) => (wide ? Float64Array : positionArray(cloud))

  // The points of the clouds of `list` for as long as `run(read)` goes on. `read()` gives
  // `pointsOf` (a promise of it where there is something to read): pointsOf(cloud) is the
  // cloud with its arrays, as a copy of its record that the run keeps.
  //   - One that has its arrays is copied at the call. A computed cloud lets them go as soon
  //     as its octree is built, at any moment; the arrays themselves are never written over.
  //   - One kept in its octree alone (core/lod/streamed.js isKeptInOctree) is read. What
  //     that takes is held from the call, before a step takes its memory, which then leaves
  //     it out. So a run takes its other inputs first and reads where it would wait anyway.
  //     Arrays that do not fit are refused; a project closed or a cloud replaced while it
  //     was read ends as a Cancel does.
  // `want`: what the run takes of each point read (core/lod/extract.js partLayout, all of it
  // by default), `wide`: its positions in doubles, and `heldByStep`: the run's step counts
  // what is read, so it is not held here as well. A copy that was read is the run's own
  // (`readCopy`).
  function holdCloudPoints(list, run, want = {}) {
    const taken = new Map()
    for (const cloud of list) if (cloud.pos) taken.set(toRaw(cloud), { ...toRaw(cloud) })
    const asTaken = (cloud) => taken.get(toRaw(cloud)) ?? cloud
    const wanted = list.filter(isKeptInOctree)
    return wanted.length ? holdFor(wanted, run, want, asTaken) : run(() => asTaken)
  }
  // `use(pointsOf)` with those arrays; at once where there is nothing to read.
  const withCloudPoints = (list, use, want) =>
    holdCloudPoints(
      list,
      (read) => {
        const points = read()
        return points instanceof Promise ? points.then(use) : use(points)
      },
      want,
    )

  async function holdFor(wanted, run, want, asTaken) {
    const pid = projectId()
    const held = [] // the releases of what their arrays take
    const bytesOf = (cloud) => cloud.count * pointBytes(partLayout(cloud.lod.layout, want), positionsOf(cloud, want))
    let left = 0 // what the budget leaves beside the arrays held here
    // `room`: that of the run's step, where the step holds the arrays.
    async function read(room = left) {
      const copies = new Map() // the cloud → it with its arrays
      for (const cloud of wanted) {
        const raw = toRaw(cloud)
        const t0 = performance.now()
        const pieces = readPieces(cloud.lod, room)
        // Held while the read goes on alone: held for the whole run, they would come out of
        // what its step may plan.
        const release = want.heldByStep ? null : holdBytes(pieces.bytes, pieces.bytes)
        const points = await readCloudPoints(cloud, want, pieces.pieceBytes).finally(() => release?.())
        const { count, pos, col, nrm, attributes } = points
        // No attributes are no `attributes`, as on a cloud that has its arrays.
        copies.set(raw, {
          ...toRaw(cloud),
          count,
          pos: markRaw(pos),
          col: col ? markRaw(col) : null,
          ...(nrm ? { nrm: markRaw(nrm) } : {}),
          attributes: Object.keys(attributes).length ? markRaw(attributes) : undefined,
          readCopy: true,
        })
        log(
          `"${cloud.name}": ${count.toLocaleString('en')} points read from its octree in ` +
            `${((performance.now() - t0) / 1000).toFixed(1)} s`,
          'info',
          'Products',
        )
      }
      if (projectId() !== pid || !wanted.every((c) => clouds.value.some((x) => toRaw(x) === toRaw(c))))
        throw new DOMException('the cloud was replaced or its project closed while it was read', 'AbortError')
      return (cloud) => copies.get(toRaw(cloud)) ?? asTaken(cloud)
    }
    try {
      if (!want.heldByStep)
        for (const cloud of wanted) {
          const { release, room } = reserveRead(bytesOf(cloud))
          held.push(release)
          left = room
        }
      return await run(read)
    } catch (err) {
      showRefusal(err)
      throw err
    } finally {
      for (const release of held) release()
    }
  }

  // A cloud written from its octree (a streamed cloud's export): → { blob, count }
  // `sim` (a georeference) with `crsCode` places a LAS, LAZ or E57 in the project's CRS
  // (`crsWkt` names it in an E57); `filter` ({ excludeClasses, region }) keeps only the
  // points the Points filters keep.
  async function exportCloudLod(
    cloud,
    {
      format,
      color = true,
      sim = null,
      crsCode = null,
      geographic = false,
      vertical = null,
      filter = null,
      name,
      crsWkt = null,
      scanOrder = false,
    } = {},
    onProgress,
  ) {
    const pid = projectId()
    if (!cloud?.lod || !pid) throw new Error('the cloud has no octree')
    const { data, hierarchy } = await lodFiles(pid, cloud.lod)
    return workerExportLod(
      {
        lod: JSON.parse(JSON.stringify(cloud.lod)),
        data,
        hierarchy,
        format,
        color,
        sim: sim ? JSON.parse(JSON.stringify(sim)) : null,
        crsCode,
        geographic,
        vertical,
        filter: filter ? JSON.parse(JSON.stringify(filter)) : null,
        scanOrder,
        name: name ?? cloud.name,
        crsWkt,
      },
      { onLog: (m, l, c) => log(m, l, c ?? 'Products'), onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f) },
    )
  }

  // A cloud's octree as a 3D Tiles tileset (core/lod/tiles3d.js), one tile per node:
  // placement { sim, origin, transform } from the caller. → { blob, tiles, contentTiles, points, levels }
  async function exportCloudTiles(
    cloud,
    { sim = null, origin, transform = null, curvatureR = 0, color = true } = {},
    onProgress,
  ) {
    const pid = projectId()
    if (!cloud?.lod || !pid) throw new Error('the cloud has no octree')
    const { data, hierarchy } = await lodFiles(pid, cloud.lod)
    return workerExportPointTiles(
      { lod: JSON.parse(JSON.stringify(cloud.lod)), data, hierarchy, sim, origin, transform, curvatureR, color },
      { onLog: (m, l, c) => log(m, l, c ?? 'Products'), onProgress: (d, t, lbl, f) => onProgress?.(d, t, lbl, f) },
    )
  }

  // The points of one tile of a neighbourhood edit, on the pool and on one worker alike.
  // Fewer than asked change the result only where a tile of the asked size holds more
  // than fits: every other tile is cut the same.
  async function fitTilePoints({ lod, data, hierarchy, mode, settings }) {
    const budget = budgetOf(settings)
    const asked = Math.max(MIN_TILE_POINTS, settings.tilePoints ?? MAX_TILE_POINTS)
    const tilePoints = Math.max(MIN_TILE_POINTS, Math.min(asked, Math.floor(budget / EDIT_BYTES_PER_POINT)))
    reserveFor({ step: 'classify', bytes: tilePoints * EDIT_BYTES_PER_POINT })
    if (tilePoints >= asked || lod.points <= tilePoints) return tilePoints
    let largest
    try {
      const plan = await workerPlanLodEdit({ lod, data, hierarchy, mode, settings, tilePoints: asked }, { worker: 0 })
      largest = plan.tiles.reduce((m, t) => Math.max(m, t.estimate), 0)
    } finally {
      await workerReleaseLodSource(0).catch(() => {})
    }
    if (largest > tilePoints)
      showReduced(
        memoryNotice('classify', msg('memory.change.cloudTiles'), largest * EDIT_BYTES_PER_POINT, budget),
        'Products',
      )
    return tilePoints
  }

  // A neighbourhood edit's tiles on the pool (core/lod/transform.js planTiledEdit): each
  // worker takes the next tile until none is left, and writes its output to a temporary
  // file; the outlier filter's limit comes from every tile's statistics; one worker
  // builds the octree from the files. → the octree's metadata, or undefined where one
  // worker does it all (one tile, one worker, an outlier filter that is not last, or
  // `settings.split === false`). `settings.tilePoints`: fitTilePoints.
  async function editTilesOnPool(input, onProgress) {
    const { mode, settings } = input
    const methods = settings.methods ?? []
    if (POOL_SIZE < 2 || settings.split === false || !TILED_EDITS.has(mode)) return undefined
    if (mode === 'filter' && methods.includes('sor') && methods.at(-1) !== 'sor') return undefined
    const t0 = performance.now()
    const budget = budgetOf(settings)
    const { tilePoints } = settings
    const files = { lod: input.lod, data: input.data, hierarchy: input.hierarchy }
    const plan = await workerPlanLodEdit({ ...files, mode, settings, tilePoints }, { worker: 0 })
    const n = plan.tiles.length
    // On a small budget fewer tiles run at once.
    const workers = Math.min(POOL_SIZE, n, Math.max(1, Math.floor(budget / (tilePoints * EDIT_BYTES_PER_POINT))))
    reserveFor({ step: 'classify', bytes: workers * tilePoints * EDIT_BYTES_PER_POINT })
    if (n < 2) {
      await workerReleaseLodSource(0)
      return undefined
    }
    log(
      `${plan.label}: ${pluralize(n, 'tile')} of up to ${(tilePoints / 1e6).toFixed(1)} M points with a ` +
        `${plan.halo.toPrecision(3)}-unit margin, on ${pluralize(workers, 'worker')}`,
      'info',
      'Products',
    )
    const dir = `edit-${input.name}`
    const results = new Array(n)
    let next = 0,
      done = 0,
      failed = false
    try {
      await Promise.all(
        Array.from({ length: workers }, async (_, w) => {
          try {
            while (!failed && next < n) {
              const tile = next++
              results[tile] = await workerEditLodTile({ ...files, plan, tile, dir }, { worker: w })
              done++
              onProgress?.(
                done,
                n + 1,
                mode === 'filter' ? msg('progress.label.filteringTiles') : msg('progress.label.classifyingTiles'),
                done / (n + 1),
              )
            }
          } catch (err) {
            failed = true
            throw err
          }
        }),
      )
    } finally {
      await Promise.all(Array.from({ length: workers }, (_, w) => workerReleaseLodSource(w).catch(() => {})))
    }
    let limit = null
    if (plan.sor) {
      const s = outlierLimit(results.map((r) => r.stats).filter(Boolean), plan.sor.stdRatio)
      limit = s.limit
      log(
        `Filter (outlier): mean neighbour distance ${s.mu.toFixed(4)} ±${s.sigma.toFixed(4)} over the whole cloud, limit ${limit.toFixed(4)}`,
        'info',
        'Products',
      )
    }
    if (mode === 'classify-ground') {
      log(classCountsLine(results.map((r) => r.counts)), 'info', 'Products')
      const note = clothNote(
        results.map((r) => r.cloth),
        settings.clothResolution ?? 1,
        settings.metresPerUnit ?? 1,
      )
      if (note) log(note, 'warn', 'Products')
    }
    log(
      `${plan.label}: ${pluralize(n, 'tile')} on ${pluralize(workers, 'worker')} in ${((performance.now() - t0) / 1000).toFixed(1)} s`,
      'info',
      'Products',
    )
    // The tiles filled n / (n + 1) of the bar; the octree of their outputs fills the rest.
    return buildOnPool(
      (pool, report) =>
        workerTransformLod(
          { ...input, tiles: { dir, plan, limit }, pool },
          {
            onLog: (m, l, c) => log(m, l, c ?? 'Products'),
            onProgress: (d, t) => report?.(d, t, msg('progress.label.sortingOctree'), d / Math.max(1, t)),
          },
        ),
      {
        dir: input.dir,
        name: input.name,
        report: { kind: 'edit', sourcePoints: input.lod.points },
        budgetBytes: settings.memBudgetBytes,
      },
      progressShare(onProgress, n / (n + 1), 1 / (n + 1)),
    )
  }

  // An edit of a cloud in its octree (core/lod/transform.js): its points go through the
  // edit into a new octree. mode 'crop' (invert) | 'mask' | 'classify' | 'filter' |
  // 'classify-ground' | 'transform'.
  // `refines`: the result is the source itself with its new points: its record, with a new
  // generation (what was made from it is outdated). Else a new cloud beside it, as every
  // other edit is non-destructive.
  // `added(cloud, replaced)`: what else changes with it (its source hidden, its undo step),
  // done in the same turn, before it is saved: a view that saw the two apart would take the
  // result of an edit for a new import and move the camera (core/products/editFraming.js).
  // → the cloud; undefined where no point would be left (said, and nothing changes); null
  // where it could not be made.
  async function editStreamedCloud(source, { mode, settings = {}, name, refines = false, added = null }, onProgress) {
    const pid = projectId()
    if (!source?.lod || !pid) return null
    const id = refines ? source.id : makeCloudId()
    const fileName = `${id}-${Date.now().toString(36)}`
    startBuilding(fileName)
    try {
      const { data, hierarchy } = await lodFiles(pid, source.lod)
      const dir = await opfs.lodDir(pid)
      const input = {
        lod: JSON.parse(JSON.stringify(source.lod)),
        data,
        hierarchy,
        dir,
        name: fileName,
        mode,
        settings: JSON.parse(JSON.stringify(settings)),
      }
      if (TILED_EDITS.has(mode)) input.settings.tilePoints = await fitTilePoints(input)
      const meta =
        (await editTilesOnPool(input, onProgress)) ??
        (await buildOnPool(
          (pool, report) =>
            workerTransformLod(
              { ...input, pool },
              {
                onLog: (m, l, c) => log(m, l, c ?? 'Products'),
                onProgress: (d, t, lbl, f) => report?.(d, t, lbl, f),
              },
            ),
          {
            dir,
            name: fileName,
            report: { kind: 'edit', sourcePoints: source.lod.points },
            budgetBytes: settings.memBudgetBytes,
          },
          onProgress,
        ))
      if (projectId() !== pid) {
        await discard(dir, meta)
        log(`Cloud edit: "${name}" was not added — its project was closed while the edit ran`, 'warn', 'Products')
        return null
      }
      if (!meta.points) {
        await discard(dir, meta)
        log('Cloud edit: the result is empty — nothing was added', 'warn', 'Products')
        return undefined
      }
      const points = { createdAt: Date.now(), count: meta.points, pos: null, col: null, lod: markRaw(meta) }
      let cloud, replaced
      if (refines) {
        // As it is now: renamed or restyled while the edit ran, or removed.
        const at = clouds.value.findIndex((c) => c.id === source.id)
        if (at < 0) {
          await discard(dir, meta)
          log('Selection edit: the cloud was removed while the edit ran', 'warn', 'Products')
          return undefined
        }
        replaced = clouds.value[at]
        clouds.value.splice(at, 1, { ...toRaw(replaced), ...points })
        cloud = clouds.value[at]
      } else {
        clouds.value.push({
          id,
          name,
          kind: 'dense',
          derived: true,
          basedOn: [stampOf(source)],
          ...(source.imported ? { imported: true } : {}),
          ...(source.keptInOctree ? { keptInOctree: true } : {}),
          cameras: markRaw(new Map()),
          ...points,
          ...(source.style ? { style: JSON.parse(JSON.stringify(source.style)) } : {}),
        })
        cloud = clouds.value.at(-1)
      }
      selectedCloudId.value = cloud.id
      added?.(cloud, replaced)
      await save()
      return cloud
    } finally {
      endBuilding(fileName)
      await prune().catch(() => {})
    }
  }

  return {
    // For a caller outside the steps (an export): it waits for a step's hold as the build
    // does, and the step's Cancel does not end its wait. `signal`: what does.
    buildCloudLod: (cloudId, onProgress, { signal = null } = {}) => {
      const built = buildCloudLod(cloudId, onProgress)
      return signal ? untilCancelled(built, signal) : built
    },
    whenLodMayBuild,
    withLodBuildsHeld,
    openCloudLod,
    importStreamedCloud,
    importCopcCloud,
    extractCloudPoints,
    countRegion,
    withCloudPoints,
    holdCloudPoints,
    keepInOctree,
    exportCloudLod,
    exportCloudTiles,
    editStreamedCloud,
    pruneLod: prune,
  }
}
