// How fast a processor computes depth maps here, for the machine profile: a crop of a photo
// matched against all its sources as the run would match it, the crop doubling while a call is
// short (core/rateProbe.js timeSizes), within one time limit. A crop's speed serves to choose
// a processor; a time is told only from that of a whole photo.

import { CPU, GPU } from '../../core/computeDecision.js'
import { autoBestK, depthMapForImage, depthMapSettings, resolveViewSelection } from '../../core/dense/mvs.js'
import { cropView, depthCrops } from '../../core/dense/depthDecision.js'
import { startThreadPool } from '../../core/sfm/reconstruction.js'
import { timeSizes } from '../../core/rateProbe.js'
import { ensureDevice } from '../gpu/device.js'
import { computeDepthMapGPU, prepareDepthMapGPU } from '../gpu/depthMapGpu.js'
import { createRasterCache, referenceView, sourceView } from './depthRasters.js'
import { depthThreads } from './depthBackend.js'

export function makeDepthMeasureOps({ rasterize }) {
  // `ref` and `sources`: the images as computeDepthMaps takes them; `pos`: the sparse
  // positions of the reference; `settings`: the run's, resolved for the method measured.
  // → timeSizes' result, a unit being one working pixel against one source; `samples` as
  // [{ width, height, ms }]. Reading the photos, compiling the shader or starting the threads,
  // and the first call, which the run needs in any case, are not in the limit.
  async function measureDepthMaps([{ ref, sources, pos, settings, processor, limitMs, firstLimitMs, wholeMs }]) {
    const o = depthMapSettings(settings)
    let kernel // undefined: the WASM kernel
    if (processor === GPU) {
      if (!(await ensureDevice()))
        return { result: { ms: 0, done: false, failed: 'no adapter', units: 0, samples: [] } }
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
    const sizes = crops.map((rect) => {
      const size = { width: rect.x1 - rect.x0, height: rect.y1 - rect.y0, rect }
      return { size, units: size.width * size.height * srcs.length }
    })
    // A GPU call that is waited on can be given up; one on the processor runs to its end.
    const { samples, ...timed } = await timeSizes(({ rect }) => unit(rect), sizes, {
      limitMs,
      firstLimitMs,
      wholeMs,
      canCut: processor === GPU,
    })
    return {
      result: { ...timed, samples: samples.map(({ size: { width, height }, ms }) => ({ width, height, ms })) },
    }
  }

  return { measureDepthMaps }
}
