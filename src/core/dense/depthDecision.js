// Build Depth Maps before it starts and when it leaves the GPU: the work of each method as
// the decision function takes it (computeDecision.js), the crops of a photo its speed is
// measured on, and what the user is told about the time. Pure; the run measures and shows
// (stores/reconstruction/depthChoice.js, depthRun.js, workers/ops/depthMeasure.js).

import { CPU, GPU, REASONS } from '../computeDecision.js'
import { DENSE_TUNING } from '../tuning.js'
import { scoped } from '../i18n/msg.js'
import { roughDuration } from '../runTimes.js'
import { project } from './denseGeometry.js'
import { cropK, cropPlane } from './depthTiles.js'
import { depthRangeOf } from './depthMap.js'
import { projectDensePeakBytes } from './memBudget.js'

const D = scoped('depthMaps')

/** The step name of a method ('full' | 'fast') for the decision function. */
export const depthStep = (method) => `depth-${method}`

// A unit of depth-map work is one working pixel matched against one source view in the
// first pass. `maps` = [{ uuid, pixels, sources }].
const passUnits = (maps) => maps.reduce((a, m) => a + m.pixels * m.sources, 0)

/**
 * The units a run in `phase` (its journal's) has left: `now` in the pass under way, `later` in
 * the geometric pass of the Full method after it. `saved`: the uuids that this pass has done,
 * `kept` those that no pass computes.
 */
export function depthUnitsLeft(maps, method, { phase = 'pass1', saved = [], kept = [] } = {}) {
  const without = (...lists) => {
    const done = new Set(lists.flat())
    return passUnits(maps.filter((m) => !done.has(m.uuid)))
  }
  const share = method === 'full' && maps.length > 1 ? DENSE_TUNING.geomPassShare : 0
  if (phase === 'pass1') return { now: without(saved, kept), later: share * without(kept) }
  return { now: phase === 'pass2' ? share * without(saved, kept) : 0, later: 0 }
}

/**
 * The `work` of decide() for one method over `maps`: `settings` as the run resolved them
 * for it ({ maxDim, window, windowStep, iterations }), `processors` those that can run
 * here, `workers` the CPU's lanes. A split of the two never pays for depth maps, so the
 * step has none.
 */
export function depthWork(method, { maps, settings, processors, workers = 1 }) {
  const full = method === 'full'
  const pixels = maps.reduce((m, x) => Math.max(m, x.pixels), 0)
  const nSources = maps.reduce((m, x) => Math.max(m, x.sources), 0)
  const { depthTilePx: tilePx, depthTileOverlap: tileOverlap } = DENSE_TUNING
  // What the GPU holds for one call with the smallest tiles of the run.
  const vram = projectDensePeakBytes({
    nImages: 1,
    pixels: [pixels],
    maxDim: settings.maxDim,
    nSources,
    backend: 'gpu',
    planarPrior: full,
    geomPass: full,
    geomCacheMaps: 0,
    tilePx,
    tileOverlap,
  })
  const kernelPixels = Math.min(pixels, (tilePx + 2 * tileOverlap) ** 2)
  // What a unit costs: the window's samples and the sweeps.
  const cost = (Math.floor((2 * settings.window) / (settings.windowStep || 1)) + 1) ** 2 * settings.iterations
  const { now, later } = depthUnitsLeft(maps, method)
  return {
    units: now + later,
    processors,
    workers,
    unitCost: { gpu: cost, cpu: cost },
    vramItemBytes: vram.gpu + vram.method,
    // The kernel's state buffer, 16 B a pixel.
    largestBufferBytes: 16 * kernelPixels,
    equalResults: false,
    split: false,
  }
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/**
 * The crops a measurement tries, smallest first: a square around the middle of the photo's
 * sparse points (`pos`, flat xyz) whose side doubles from `first` px up to the whole photo.
 * However few points a crop holds, it is searched over the photo's own depth range, so the
 * first one is always small. `ref`: { width, height, K, cam }.
 * → { crops: [{ x0, y0, x1, y1 }] (end exclusive), depthRange: { depthMin, depthMax } }
 */
export function depthCrops(ref, pos, first = DENSE_TUNING.depthMeasurePx) {
  const { width, height, K, cam } = ref
  const seen = []
  const view = { R: cam.R, t: cam.t, K }
  for (let i = 0; i < pos.length; i += 3) {
    const p = project(view, pos[i], pos[i + 1], pos[i + 2])
    if (p && p.u >= 0 && p.v >= 0 && p.u < width && p.v < height) seen.push(p)
  }
  const median = (values) => values.sort((a, b) => a - b)[values.length >> 1]
  const u = seen.length ? median(seen.map((p) => p.u)) : width / 2
  const v = seen.length ? median(seen.map((p) => p.v)) : height / 2
  const depthRange = depthRangeOf(seen.map((p) => p.depth))
  const crops = []
  for (let side = first; ; side *= 2) {
    const w = Math.min(side, width),
      h = Math.min(side, height)
    const x0 = Math.round(clamp(u - w / 2, 0, width - w)),
      y0 = Math.round(clamp(v - h / 2, 0, height - h))
    crops.push({ x0, y0, x1: x0 + w, y1: y0 + h })
    if (w === width && h === height) return { crops, depthRange }
  }
}

/** depthMapForImage's reference view, cut to `rect`. */
export const cropView = (ref, rect) => ({
  ...ref,
  gray: cropPlane(ref.gray, ref.width, rect),
  width: rect.x1 - rect.x0,
  height: rect.y1 - rect.y0,
  K: cropK(ref.K, rect.x0, rect.y0),
})

/**
 * The time `units` take on `backend` by the rates the profile has (computeDecision.js
 * ratesFor) → { seconds: null when nothing is known, atLeast: the processor did not end its
 * unit in the time limit, so the time is a lower bound }.
 */
export function depthTime(rates, backend, units) {
  const side = backend === GPU ? 'gpu' : 'cpu'
  const rate = rates?.[side],
    bound = rates?.atMost?.[side]
  if (rate > 0) return { seconds: units / rate, atLeast: false }
  return bound > 0 ? { seconds: units / bound, atLeast: true } : { seconds: null, atLeast: false }
}

/**
 * depthTime of the units `left` (depthUnitsLeft) of a run that left the GPU. A pass that
 * starts on the CPU runs on `lanes` workers, whose speed together is the one `rates` has; the
 * pass that left the GPU (`moved`) stays on its one. `laneRate`: what one worker did in this
 * run, where the CPU was not measured before it.
 */
export function depthTimeMoved({ left, lanes, moved, laneRate = null, rates }) {
  const units = (moved ? lanes : 1) * left.now + left.later
  return depthTime(laneRate > 0 ? { cpu: lanes * laneRate } : rates, CPU, units)
}

const timeOf = ({ seconds, atLeast }) =>
  seconds == null
    ? D('notice.unknownTime')
    : D(atLeast ? 'notice.atLeast' : 'notice.about', { time: roughDuration(seconds) })

/**
 * What to tell before a run starts → { title, message }, or null when there is nothing:
 * the maps run on the CPU (why, the method, the time), a continued run's fit in memory only on
 * the GPU, or the Full method takes long on the GPU (the time). `gpuOff`: the GPU is turned off in the settings.
 */
export function depthNotice({ method, backend, reason, gpuOff = false, seconds, atLeast = false }) {
  const time = timeOf({ seconds, atLeast })
  if (backend === CPU)
    return {
      title: D('notice.cpu.title'),
      // A message's choices cannot hold a hyphen.
      message: D('notice.cpu.message', { why: gpuOff ? 'off' : reason.replaceAll('-', '_'), method, time }),
    }
  if (reason === REASONS.ramLimit)
    return { title: D('notice.onlyGpu.title'), message: D('notice.onlyGpu.message', { method, time }) }
  if (method === 'full' && seconds > DENSE_TUNING.depthLongRunS)
    return { title: D('notice.long.title'), message: D('notice.long.message', { time }) }
  return null
}

/**
 * What to say when a run leaves the GPU. `cause`: 'gpu-errors' | 'device-lost' |
 * 'gpu-check' | 'shader' | 'no-adapter'. `seconds` null: no time is known until the first
 * map on the CPU is done.
 */
export function depthMovedNotice({ cause, method, seconds, atLeast = false }) {
  return D('moved.message', {
    cause: D(`moved.cause.${cause}`),
    method,
    known: seconds == null ? 'no' : 'yes',
    time: timeOf({ seconds, atLeast }),
  })
}
