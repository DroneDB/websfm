// What the automatic detail of the depth maps is chosen by (core/dense/depthDetail.js): the
// limits of the computer, the memory of the depth maps and of the dense cloud at High, the
// browser storage and the time of the depth maps at High. A run and the dialog before it
// (depthRun.js) both choose here.

import { CPU, GPU } from '../../core/computeDecision.js'
import { HIGH_DETAIL, pickDepthDetail } from '../../core/dense/depthDetail.js'
import { holdToTextureLimit, nativeLongSide, qualityToMaxDim } from '../../core/dense/depthMap.js'
import { depthMapWork, depthUnitsLeft, largestMap, plausibleGeomShare } from '../../core/dense/depthDecision.js'
import { depthBudgets, planRunSize } from '../../core/dense/depthPreflight.js'
import { depthRunShape } from '../../core/dense/depthReuse.js'
import { depthMapSize, depthVramMap } from '../../core/dense/depthVramMap.js'
import { fusionFitsAsAsked } from '../../core/dense/fusionPlan.js'
import { capacityCheck, DETAIL_SCALE } from '../../core/dronedb/capacityGate.js'
import { FORECAST_VIEWS, forecastDensePoints, forecastRunBytes } from '../../core/storageForecast.js'
import { planDepthVram } from '../../core/vramPlan.js'
import { timeFor } from '../../core/runTimes.js'
import { DENSE_TUNING } from '../../core/tuning.js'
import { projectStorageShortfall } from '../../composables/useStorageForecast.js'
import { loadProfile } from '../stepDecision.js'

/** The geometric pass as a share of the first one for a choice of chooseDepthRun: the last
 *  run's on this computer, where it can be one. */
export function depthGeomShare({ key, backend }) {
  const kept = loadProfile(key)?.geomShare?.[backend === GPU ? 'gpu' : 'cpu']
  return plausibleGeomShare(kept) ? kept : DENSE_TUNING.geomPassShare
}

// The working size of the maps at High.
const highMaxDim = (images) => qualityToMaxDim(HIGH_DETAIL, nativeLongSide(images.map((meta) => ({ meta }))))

// The memory budget takes the depth maps at their size at High, and fusion their cloud. A run
// that can use the GPU is planned there, which holds no less than the CPU, where it may go yet.
function fitsMemory({ images, uses, reach, mapped, settings, info, useGpu: onGpu, gpuLimits, persisting }) {
  const maxDim = highMaxDim(images)
  const method = settings.method && settings.method !== 'auto' ? settings.method : onGpu ? 'full' : 'fast'
  const shape = depthRunShape(settings, { method, maxDim })
  const fit = planRunSize({
    images,
    uses,
    reach,
    settings,
    onGpu,
    texLimit: info.maxTextureDim,
    streamMaps: persisting,
    full: shape.planarPrior || shape.geomPass,
    quality: HIGH_DETAIL,
    ...depthBudgets(settings),
  })
  if (!fit || fit.reduced) return false
  // A side past the GPU's texture limit, with no tiles, is held at the limit.
  if (onGpu && !fit.tilePx && holdToTextureLimit(maxDim, maxDim, info.maxTextureDim).held) return false
  const limits = onGpu && gpuLimits(fit.proj.total - fit.proj.onGpu)
  if (limits) {
    const map = { ...depthVramMap(images, { ...shape, tilePx: fit.tilePx }), tilePx: fit.tilePx }
    if (!planDepthVram({ ...map, limits }).gpu) return false
  }
  const maps = mapped.map((i) => ({ ...depthMapSize(images[i], maxDim), hasNormals: true }))
  return fusionFitsAsAsked(maps, forecastDensePoints(maps, DENSE_TUNING.depthHighViews), settings)
}

// The free storage holds the depth maps at High and their cloud, by the forecast of each.
async function fitsStorage({ images, mapped }) {
  const maxDim = highMaxDim(images)
  const sizes = mapped.map((i) => images[i])
  const maps = sizes.map((im) => depthMapSize(im, maxDim))
  const bytes =
    forecastRunBytes('depth', { sizes, maxDim }) + forecastRunBytes('dense', { maps, views: FORECAST_VIEWS })
  return !(await projectStorageShortfall(bytes))
}

// The time of `work`, the depth maps at High, from the speed this computer is known to have, or
// null.
function secondsAtHigh(work, choice) {
  if (!work.length) return null
  const { now, later } = depthUnitsLeft(work, choice.method, { geomShare: depthGeomShare(choice) })
  const side = choice.backend === CPU ? 'cpu' : 'gpu'
  const { seconds, atLeast } = timeFor(choice.rates, side, now + later)
  // A lower bound tells that High is too slow, never that it is quick enough.
  return atLeast && !(seconds > DENSE_TUNING.depthHighMaxS) ? null : seconds
}

// Whether a run measures the speed first: nothing at all is known of it, or that of far smaller
// maps, or of a crop on the GPU (depthChoice.js `forTime`).
function isUntimed({ rates, backend }) {
  if (backend === GPU && rates?.crop?.gpu) return true
  if (rates?.small?.[backend === CPU ? 'cpu' : 'gpu']) return true
  const side = backend === CPU ? 'cpu' : 'gpu'
  return ![rates, rates?.atMost, rates?.late].some((r) => r?.[side])
}

/**
 * The automatic detail → pickDepthDetail's, with `untimed` where the time could not be told
 * as nothing was measured yet.
 *
 * @param {object} p
 * @param {string | null} p.kept     what the project keeps for this work (depthDetail.js
 *                                   keptDetail)
 * @param {object[]} p.images        every photo of the run as the worker takes it
 * @param {Map} p.views              each photo's source views; `uses`, in run order, and
 *                                   `reach()` as the run plans with them (depthPreflight.js
 *                                   planDepthViews)
 * @param {number[]} p.mapped        the indices of the photos that get a map
 * @param {object} p.settings        the run's settings, its memory budget among them
 * @param {object} p.info            the depth worker's { maxTextureDim }
 * @param {(ramBytes: number) => object | null} p.gpuLimits  what the GPU holds beside a run
 *                                   that takes so much of the computer's memory (gpuStep.js),
 *                                   null: not known
 * @param {boolean} p.persisting     the maps are saved as they are made
 * @param {object | null} p.limits   the limits of the computer of a project that has them,
 *                                   which count the photos that the model places
 * @param {(size: number) => Promise<object>} p.speed  chooseDepthRun's choice with the speed for
 *                                   maps of so many pixels; asked only where the time decides
 */
export async function chooseDepthDetail(p) {
  if (p.kept) return pickDepthDetail({ kept: p.kept })
  const { images, mapped, limits } = p
  const facts = {
    limits: !capacityCheck({ step: 'depth', limits, photos: images, scale: DETAIL_SCALE[HIGH_DETAIL] }),
    memory: true,
    storage: true,
  }
  if (facts.limits) facts.memory = fitsMemory(p)
  if (facts.limits && facts.memory) facts.storage = await fitsStorage({ images, mapped })
  if (!(facts.limits && facts.memory && facts.storage)) return pickDepthDetail(facts)
  const work = depthMapWork(images, p.views, mapped, highMaxDim(images))
  const choice = await p.speed(largestMap(work))
  return { ...pickDepthDetail({ ...facts, seconds: secondsAtHigh(work, choice) }), untimed: isUntimed(choice) }
}
