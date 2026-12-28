// How fast a processor computes depth maps here, for the machine profile: one crop of a
// photo matched against all its sources as the run would match it, the crop doubling
// while one takes less than a second (core/rateProbe.js timeGrowing), all within one time limit.

import { CPU, GPU } from '../../core/computeDecision.js'
import { autoBestK, depthMapForImage, depthMapSettings, resolveViewSelection } from '../../core/dense/mvs.js'
import { cropView, depthCrops } from '../../core/dense/depthDecision.js'
import { startThreadPool } from '../../core/sfm/reconstruction.js'
import { timeGrowing, timeUnit } from '../../core/rateProbe.js'
import { ensureDevice } from '../gpu/device.js'
import { computeDepthMapGPU, prepareDepthMapGPU } from '../gpu/depthMapGpu.js'
import { createRasterCache, referenceView, sourceView } from './depthRasters.js'
import { depthThreads } from './depthBackend.js'

export function makeDepthMeasureOps({ rasterize }) {
  // `ref` and `sources`: the images as computeDepthMaps takes them; `pos`: the sparse
  // positions of the reference; `settings`: the run's, resolved for the method measured.
  // → { ms, done, failed, limitMs, units } (timeGrowing's), `units` of the crop it is for.
  // Reading the photos and compiling the shader or starting the threads, which the run needs
  // in any case, are not in the limit.
  async function measureDepthMaps([{ ref, sources, pos, settings, processor, limitMs }]) {
    const o = depthMapSettings(settings)
    let kernel // undefined: the WASM kernel
    if (processor === GPU) {
      if (!(await ensureDevice())) return { result: { ms: 0, done: false, failed: 'no adapter', units: 0 } }
      await prepareDepthMapGPU()
      kernel = computeDepthMapGPU
    } else if (processor === CPU && depthThreads(settings)) await startThreadPool(depthThreads(settings))

    const { ready } = createRasterCache({
      rasterize,
      images: [ref, ...sources],
      order: [0],
      srcUuidsByImg: new Map([[0, sources.map((s) => s.uuid)]]),
      maxDim: o.maxDim,
    })
    const view = referenceView(ref, await ready(ref))
    const srcs = []
    for (const s of sources) srcs.push(sourceView(s, await ready(s)))
    const mapSettings = {
      window: o.window,
      iterations: o.iterations,
      bestK: o.bestK > 0 ? o.bestK : autoBestK(srcs.length),
      coarseLong: o.coarseLong,
      bilateralSigmaColor: settings.bilateralSigmaColor,
      bilateralSigmaSpatial: settings.bilateralSigmaSpatial,
      windowStep: settings.windowStep,
      viewSelection: resolveViewSelection(settings.viewSelection, !!kernel),
      planarPrior: settings.planarPrior,
      priorMaxCost: settings.priorMaxCost,
      priorIterations: settings.priorIterations,
      tilePx: settings.tilePx,
      threads: kernel ? 0 : depthThreads(settings),
    }
    const { crops, depthRange } = depthCrops(view, pos)
    // A kernel call cannot be stopped: the limit is checked between the levels and the tiles.
    const unit = (rect) => (check) =>
      depthMapForImage(cropView(view, rect), srcs, pos, { ...mapSettings, depthRange }, kernel, { onProgress: check })
    const { size, ...timed } = await timeCrops(unit, crops, limitMs, !!kernel)
    const units = (size.x1 - size.x0) * (size.y1 - size.y0) * srcs.length
    return { result: { ...timed, units } }
  }

  // `warmUp`: the GPU's first call sizes its command bands, which later ones do not pay. It
  // is the measurement itself where it took so long that a second call may not fit; its
  // failure is the timed call's to tell.
  async function timeCrops(unit, crops, limitMs, warmUp) {
    if (!warmUp) return timeGrowing(unit, crops, { limitMs })
    const first = await timeUnit(unit(crops[0]), { limitMs })
    if (first.failed == null && first.ms > limitMs / 2) return { ...first, size: crops[0], limitMs }
    return timeGrowing(unit, crops, { limitMs: Math.max(1, limitMs - first.ms) })
  }

  return { measureDepthMaps }
}
