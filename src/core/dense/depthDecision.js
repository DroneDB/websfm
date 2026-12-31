// Build Depth Maps before it starts, as it goes and when it leaves the GPU: the work of each
// method as the decision function takes it (computeDecision.js), the crops of a photo its speed
// is measured on, and what the user is told about the time. Pure; the run measures and shows
// (stores/reconstruction/depthChoice.js, depthRun.js, workers/ops/depthMeasure.js).

import { CPU, REASONS } from '../computeDecision.js'
import { DENSE_TUNING } from '../tuning.js'
import { scoped } from '../i18n/msg.js'
import { timeFor, timeText } from '../runTimes.js'
import { project } from './denseGeometry.js'
import { cropK, cropPlane } from './depthTiles.js'
import { depthRangeOf } from './depthMap.js'
import { workingPixels } from './memBudget.js'

const D = scoped('depthMaps')

/** The step name of a method ('full' | 'fast') for the decision function. */
export const depthStep = (method) => `depth-${method}`

// A unit of depth-map work is one working pixel matched against one source view in the
// first pass. `maps` = [{ uuid, pixels, sources }].
const passUnits = (maps) => maps.reduce((a, m) => a + m.pixels * m.sources, 0)

/** The work of each of `images`' maps at a working size, as `maps` below takes it: those of
 *  `indices` that have a source view (`views`: depthMap.js depthRunViews). */
export const depthMapWork = (images, views, indices, maxDim) =>
  indices.flatMap((i) => {
    const im = images[i]
    const sources = views.get(i).length
    return sources ? [{ uuid: im.uuid, pixels: workingPixels(im.width, im.height, maxDim), sources }] : []
  })

/**
 * The units a run in `phase` (its journal's) has left: `now` in the pass under way, `later` in
 * the geometric pass of the Full method after it. `saved`: the uuids that this pass has done,
 * `kept` those that no pass computes, `geomShare` the geometric pass as a share of the first.
 */
export function depthUnitsLeft(
  maps,
  method,
  { phase = 'pass1', saved = [], kept = [], geomShare = DENSE_TUNING.geomPassShare } = {},
) {
  const without = (...lists) => {
    const done = new Set(lists.flat())
    return passUnits(maps.filter((m) => !done.has(m.uuid)))
  }
  const share = method === 'full' && maps.length > 1 ? geomShare : 0
  if (phase === 'pass1') return { now: without(saved, kept), later: share * without(kept) }
  return { now: phase === 'pass2' ? share * without(saved, kept) : 0, later: 0 }
}

/** The pixels of the largest of `maps`, 0 for none. */
export const largestMap = (maps) => maps.reduce((most, m) => Math.max(most, m.pixels), 0)

/**
 * The `work` of decide() for one method over `maps`: `settings` as the run resolved them
 * for it ({ window, windowStep, iterations }), `processors` those that can run here,
 * `workers` the CPU's lanes, `gpuTooSmall` the word of the plan of the GPU memory (vramPlan.js
 * planDepthVram).
 */
export function depthWork(method, { maps, settings, processors, workers = 1, gpuTooSmall = false }) {
  // What a unit costs: the window's samples and the sweeps.
  const cost = (Math.floor((2 * settings.window) / (settings.windowStep || 1)) + 1) ** 2 * settings.iterations
  const { now, later } = depthUnitsLeft(maps, method)
  return {
    units: now + later,
    processors,
    workers,
    unitCost: { gpu: cost, cpu: cost },
    size: largestMap(maps),
    gpuTooSmall,
    equalResults: false,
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
 * The speed of a run by the maps it has made: all of them, as maps of one size can differ in
 * cost and a few say little. Each pass has its own count, and in it each processor: the time
 * since the map before is that of the processor that made the map. `lanes` workers run side by
 * side and land their maps in clumps, so the speed is taken over whole rounds of them: the time
 * from a map to the map `lanes` later is that of one map, and the first ones, which hold the
 * start, only say where the timing begins. Nothing is told before `least` maps are timed: a
 * time taken from one map was off by up to two on a fast GPU, which has two maps under way at
 * once. A wait far longer than the usual round (`depthAwayFactor`) is no work on a map, as
 * with a computer that slept or a question about a full storage: it counts as a usual one.
 */
export function createDepthPace({ least = 4 } = {}) {
  let pass = null,
    last = 0, // the time of the map before, of either processor
    counts = new Map() // processor → { units: the sum at each map, waits: the time before it }
  return {
    /**
     * A map of `size` units landed at `ms`, made in `of` (the pass) by the GPU or not.
     * → { rate: units a second, maps: the maps that it is taken from, first: whether it is the
     * first that this count gives }, or null while there is none.
     */
    landed({ size, ms, of, gpu = true, lanes = 1 }) {
      if (of !== pass) [pass, last, counts] = [of, ms, new Map()]
      let count = counts.get(gpu)
      if (!count) counts.set(gpu, (count = { units: [], waits: [], given: false }))
      const { units, waits } = count
      units.push((units.at(-1) ?? 0) + size)
      waits.push(ms - last)
      last = ms
      if (units.length <= lanes) return null
      const maps = lanes * Math.max(1, Math.floor((units.length - lanes) / lanes))
      if (maps < least) return null
      const took = withoutAway(waits, lanes).slice(-maps)
      const time = took.reduce((a, x) => a + x, 0)
      if (!(time > 0)) return null
      const first = !count.given
      count.given = true
      return { rate: (1000 * (units.at(-1) - units[units.length - 1 - maps])) / time, maps, first }
    },
  }
}

// `waits` with each one far longer than the usual round of `lanes` maps (the median of them)
// taken as a usual one.
function withoutAway(waits, lanes) {
  const rounds = []
  for (let i = lanes; i < waits.length; i++) rounds.push(waits.slice(i - lanes + 1, i + 1).reduce((a, x) => a + x, 0))
  const usual = rounds.sort((a, b) => a - b)[rounds.length >> 1]
  return waits.map((w) => (w > DENSE_TUNING.depthAwayFactor * usual ? usual / lanes : w))
}

/** Whether a share of the geometric pass can be one of a run that nothing else held up. */
export function plausibleGeomShare(share) {
  const [least, most] = DENSE_TUNING.geomShareRange
  return share >= least && share <= most
}

/**
 * Where a pass of the matching lies in its part of the progress bar → { from, span }, as shares
 * of that part. With the geometric pass (`geomPass`) the first pass ends where that one starts.
 */
export function depthPassBar(phase, geomPass) {
  const first = geomPass ? 1 / (1 + DENSE_TUNING.geomPassShare) : 1
  return phase === 'pass2' ? { from: first, span: 1 - first } : { from: 0, span: first }
}

/**
 * timeFor of the units `left` (depthUnitsLeft) of a run that left the GPU. A pass that
 * starts on the CPU runs on `lanes` workers, whose speed together is the one `rates` has; the
 * pass that left the GPU (`moved`) stays on its one. `laneRate`: what one worker did in this
 * run, where the CPU was not measured before it.
 */
export function depthTimeMoved({ left, lanes, moved, laneRate = null, rates }) {
  const units = (moved ? lanes : 1) * left.now + left.later
  return timeFor(laneRate > 0 ? { cpu: lanes * laneRate } : rates, 'cpu', units)
}

/**
 * What to tell before a run starts → { title, message }, or null when there is nothing:
 * the maps run on the CPU (why, the method, the time), a continued run's fit in memory only on
 * the GPU, or the Full method takes long on the GPU (the time) or an unknown time there.
 * `gpuOff`: the GPU is turned off in the settings.
 */
export function depthNotice({ method, backend, reason, gpuOff = false, seconds, atLeast = false }) {
  const time = timeText({ seconds, atLeast })
  const known = seconds == null ? 'no' : 'yes'
  if (backend === CPU)
    return {
      title: D('notice.cpu.title'),
      // A message's choices cannot hold a hyphen.
      message: D('notice.cpu.message', { why: gpuOff ? 'off' : reason.replaceAll('-', '_'), method, known, time }),
    }
  if (reason === REASONS.ramLimit)
    return { title: D('notice.onlyGpu.title'), message: D('notice.onlyGpu.message', { method, known, time }) }
  if (method !== 'full') return null
  if (seconds == null) return { title: D('notice.unknown.title'), message: D('notice.unknown.message') }
  return seconds > DENSE_TUNING.depthLongRunS ? depthLongNotice({ seconds, atLeast }) : null
}

/** What a Full run on the GPU that takes long says: its time, and how to choose Fast. */
export const depthLongNotice = ({ seconds, atLeast = false }) => ({
  title: D('notice.long.title'),
  message: D('notice.long.message', { time: timeText({ seconds, atLeast }) }),
})
