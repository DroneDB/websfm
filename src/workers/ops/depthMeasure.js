// How fast a processor computes depth maps here, for the machine profile: a crop of a photo
// matched against all its sources as the run would match it, the crop doubling, and the speed
// taken from what the time grows by (core/rateProbe.js timeSizes), within one time limit. It
// assumes that a call takes a fixed time and one that grows with its pixels and sweeps, and
// that the middle of one photo stands for the maps of the run.

import { CPU, GPU } from '../../core/computeDecision.js'
import { autoBestK, depthMapForImage, depthMapSettings, resolveViewSelection } from '../../core/dense/mvs.js'
import { depthMapWork } from '../../core/dense/depthMap.js'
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
  // → { done, failed, ms, units, warmMs, samples } (timeSizes'), a unit being one pixel of the
  // run's whole map against one source; `samples` as [{ width, height, ms }]. Reading the
  // photos, compiling the shader or starting the threads, and the first call, which the run
  // needs in any case, are not in the limit.
  async function measureDepthMaps([{ ref, sources, pos, settings, processor, limitMs }]) {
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
    // A crop counts as the share of the whole map's work that its own is: a small one has no
    // pyramid, a large one and the whole map have.
    const workOf = (width, height) => depthMapWork(width, height, mapSettings)
    const perWork = (view.width * view.height * srcs.length) / workOf(view.width, view.height)
    const sizes = crops.map((rect) => ({
      size: { width: rect.x1 - rect.x0, height: rect.y1 - rect.y0, rect },
      units: perWork * workOf(rect.x1 - rect.x0, rect.y1 - rect.y0),
    }))
    const { samples, ...timed } = await timeSizes(({ rect }) => unit(rect), sizes, { limitMs })
    return {
      result: { ...timed, samples: samples.map(({ size: { width, height }, ms }) => ({ width, height, ms })) },
    }
  }

  return { measureDepthMaps }
}
