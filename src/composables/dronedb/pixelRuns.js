// The steps that read the photos themselves. A photo of a dataset whose original is not
// here cannot take part, so such a step says so instead of failing on it.
import { msg } from '../../core/i18n/msg.js'
import { render } from '../../core/i18n/index.js'
import { photosWithoutPixels } from '../../utils/dronedb/launchRules.js'
import { useLog } from '../useLog.js'
import { showToast } from '../useToasts.js'

// The pipeline's run → the console source of its refusal.
const PIXEL_RUNS = {
  runComputeDepthMaps: 'Dense',
  runDensify: 'Dense',
  runGenerateOrtho: 'Products',
  runTextureMesh: 'Products',
}
const NAMED = 3

/**
 * @param {object} pipeline usePipeline's runs
 * @param {{ images: () => object[], cameras: () => Map<string, object>|undefined }} project
 * @returns the pipeline with its pixel runs guarded
 */
export function guardPixelRuns(pipeline, { images, cameras }) {
  const { log } = useLog()
  const guarded = { ...pipeline }
  for (const [name, source] of Object.entries(PIXEL_RUNS)) {
    guarded[name] = (...args) => {
      const missing = photosWithoutPixels(images(), cameras())
      if (!missing.length) return pipeline[name](...args)
      const names = missing
        .slice(0, NAMED)
        .map((img) => img.name)
        .join(', ')
      const refusal = msg('dronedb.pixels', {
        n: missing.length,
        names: missing.length > NAMED ? `${names}, …` : names,
      })
      const reason = render(refusal)
      log(reason, 'warn', source)
      showToast(refusal, { kind: 'error', ms: 8000 })
      return Promise.resolve({ ok: false, cancelled: false, reason })
    }
  }
  return guarded
}
