// The cross-view filter beside the geometric pass of a GPU depth run (depthRun.js): a map is
// judged once its own final planes and those of every view it is judged against are saved
// (core/dense/filterSchedule.js), by workers beside the one that feeds the GPU. It reads
// staged and kept planes and writes nothing: the masks wait for the filter step, which
// judges the maps left and applies them all, so what a stopped run leaves on disk is as
// without it. A verdict does not depend on when it is made: the views of a map come from its
// own final depth and the cameras, and their planes are the final ones.

import * as opfs from '../../utils/opfs.js'
import { filterDepthMaps as workerFilterDepthMaps, POOL_SIZE, runSignal } from '../../workers/computeClient.js'
import { createViewFinder, emptyFilterTotals, filterSettings } from '../../core/dense/mvs.js'
import { createFilterSchedule } from '../../core/dense/filterSchedule.js'
import { filterSplit } from '../../core/dense/depthSplit.js'
import { DENSE_TUNING } from '../../core/tuning.js'

// Maps a worker takes at once: it reads the planes its maps share only once.
const BATCH = 4

/**
 * The workers the filter may have beside the pass, and what each holds. One for every four
 * logical processors, none below eight: the pass needs the rest for the worker that feeds
 * the GPU, its helpers and the page, and more judging beside it made its GPU work wait.
 * None either where they would need over an eighth of the budget, or where a map's views
 * do not fit one worker at once. → { workers, perWorker }
 */
export function workersBeside({ maps, planeBytes, budget }) {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 1
  const most = cores < 8 ? 0 : Math.min(DENSE_TUNING.filterOverlapWorkers, POOL_SIZE - 1, Math.floor(cores / 4))
  if (!(most > 0)) return { workers: 0, perWorker: 0 }
  const views = DENSE_TUNING.filterMaxViews > 0 ? Math.min(maps - 1, DENSE_TUNING.filterMaxViews) : maps - 1
  const split = filterSplit({ n: maps, views, planeBytes, budget: budget / 8, poolSize: most, mapsPerWorker: 1 })
  const fits = !split.byView && split.workers * split.perWorker <= budget / 8
  return fits ? { workers: split.workers, perWorker: split.perWorker } : { workers: 0, perWorker: 0 }
}

/**
 * Judge maps of `run` while the rest are made. `metas`: every map, in the order the filter
 * step takes them; `judge`: the uuids to judge; `kept` and `staged`: the uuids that are
 * final already, in their own files and in staged ones. The first failure ends the judging
 * beside the pass and is told to `onError(err)`, as does the run's Cancel: the filter step
 * judges whatever is left.
 * → null where there is nothing to do beside the pass, else { saved(map), stop() }.
 */
export async function startEarlyFilter({
  run,
  metas,
  settings,
  judge,
  kept,
  staged,
  workers,
  perWorker,
  onLog,
  onError,
}) {
  // The worker op's options (workers/ops/dense.js filterDepthMaps).
  const views = workers > 0 ? createViewFinder(metas, filterSettings(settings)) : null
  if (!views) return null
  const at = new Map(metas.map((m, k) => [m.uuid, k]))
  const entries = metas.map((m) => ({ ...m, files: null })) // the files of the final maps
  const schedule = createFilterSchedule()
  const judged = new Map() // uuid → { mask, stats }
  const sums = { totals: emptyFilterTotals(), loads: 0, hits: 0, nCand: 0, judgeMs: 0 }
  const free = Array.from({ length: workers }, (_, w) => w + 1) // worker 0 feeds the GPU
  const busy = new Set() // the file reads and batches under way
  let stopped = false
  const signal = runSignal()
  const halted = () => stopped || signal.aborted

  const track = (job, done) => {
    const tracked = job
      .catch((err) => {
        stopped = true
        onError(err)
      })
      .finally(() => {
        busy.delete(tracked)
        done?.()
        dispatch()
      })
    busy.add(tracked)
  }

  async function judgeBatch(batch, worker) {
    const refs = batch.map((b) => b.i)
    const part = await workerFilterDepthMaps(
      {
        maps: entries.slice(),
        // Each worker's plane cache as large as what it was planned to hold.
        settings: { ...settings, memBudgetBytes: 4 * workers * perWorker },
        refs,
        workers,
      },
      { worker, onLog },
    )
    refs.forEach((i, k) => judged.set(metas[i].uuid, { mask: part.masks[k], stats: part.stats[i] }))
    for (const key of Object.keys(sums.totals)) sums.totals[key] += part.totals[key]
    for (const key of ['loads', 'hits', 'nCand', 'judgeMs']) sums[key] += part[key]
  }

  function dispatch() {
    while (!halted() && free.length) {
      const batch = schedule.take(BATCH)
      if (!batch.length) return
      const worker = free.pop()
      track(judgeBatch(batch, worker), () => free.push(worker))
    }
  }

  for (const entry of kept.length
    ? await opfs.loadDepthFiles(
        run.projectId,
        kept.map((u) => metas[at.get(u)]),
      )
    : []) {
    entries[at.get(entry.uuid)] = entry
    schedule.final(at.get(entry.uuid))
  }
  for (const uuid of staged) {
    entries[at.get(uuid)] = await opfs.loadStagedDepthFiles(run.projectId, metas[at.get(uuid)])
    schedule.final(at.get(uuid))
  }

  return {
    // A map whose staged planes are saved: `map` as the worker made it.
    saved(map) {
      const i = at.get(map.uuid)
      if (i == null || halted()) return
      // Asked at once: the plane is not held past this call.
      const reads = judge.has(map.uuid) ? views(i, map.depth) : null
      track(
        opfs.loadStagedDepthFiles(run.projectId, metas[i]).then((entry) => {
          entries[i] = entry
          schedule.final(i, reads)
        }),
      )
    },
    // No more batches; what is under way is waited for, so that nothing reads the planes
    // any more. → what was judged.
    async stop() {
      stopped = true
      while (busy.size) await Promise.all([...busy])
      return { judged, ...sums }
    },
  }
}
