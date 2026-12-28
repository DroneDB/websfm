// How fast a processor computes depth maps here, for the machine profile: one crop of a
// photo matched against all its sources as the run would match it, the crop doubling
// while one takes less than a second (core/rateProbe.js timeGrowing).

import { CPU, GPU } from '../../core/computeDecision.js'
import { autoBestK, depthMapForImage, depthMapSettings, resolveViewSelection } from '../../core/dense/mvs.js'
import { cropView, depthCrops } from '../../core/dense/depthDecision.js'
import { startThreadPool } from '../../core/sfm/reconstruction.js'
import { timeGrowing } from '../../core/rateProbe.js'
import { ensureDevice } from '../gpu/device.js'
import { computeDepthMapGPU, prepareDepthMapGPU } from '../gpu/depthMapGpu.js'
import { createRasterCache, referenceView, sourceView } from './depthRasters.js'
import { depthThreads } from './depthBackend.js'

export function makeDepthMeasureOps({ rasterize }) {
  // `ref` and `sources`: the images as computeDepthMaps takes them; `pos`: the sparse
  // positions of the reference; `settings`: the run's, resolved for the method measured.
  // → { ms, done, failed, units } (timeGrowing's), `units` of the crop it is for.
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
    const crops = depthCrops(view, pos)
    const unit = (rect) => () => depthMapForImage(cropView(view, rect), srcs, pos, mapSettings, kernel)
    // The GPU's first call sizes its command bands, which later ones do not pay.
    if (kernel) await unit(crops[0])().catch(() => {}) // a failure is the timed call's to tell
    const { ms, done, failed, size } = await timeGrowing(unit, crops, { limitMs })
    const units = (size.x1 - size.x0) * (size.y1 - size.y0) * srcs.length
    return { result: { ms, done, failed, units } }
  }

  return { measureDepthMaps }
}
