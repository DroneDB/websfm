import { computed, ref } from 'vue'
import { isIntegratedGpu } from '../core/integratedGpu.js'
import { describeBrowser } from '../core/systemSummary.js'
import { requestGpuAdapter } from '../workers/gpu/deviceAdapter.js'
import { gpuName } from '../utils/systemInfo.js'
import { prefGet, prefSet } from '../utils/localPrefs.js'

// On Windows with an integrated GPU: how to give the browser the other one, until the
// user hides it (BrowserWarning.vue). The page cannot know whether there is another.
const HIDDEN_KEY = 'websfm.gpuHint.hidden'

// → whether to show it: Windows, and the GPU the steps compute on is surely integrated.
export async function probeGpuHint(nav = globalThis.navigator) {
  const { os } = describeBrowser(nav?.userAgent, { platform: nav?.userAgentData?.platform })
  if (!os.startsWith('Windows')) return false
  const adapter = await requestGpuAdapter()
  return !!adapter && isIntegratedGpu({ info: adapter.info, renderer: await gpuName() })
}

export function useGpuHint() {
  const hidden = ref(prefGet(HIDDEN_KEY) === 'true')
  const integrated = ref(false)
  if (!hidden.value)
    probeGpuHint()
      .then((yes) => (integrated.value = yes))
      // Nothing known about the GPU: nothing to say about it.
      .catch(() => {})
  function hide() {
    hidden.value = true
    prefSet(HIDDEN_KEY, 'true')
  }
  return { shown: computed(() => integrated.value && !hidden.value), hide }
}
