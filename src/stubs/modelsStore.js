// The Hub build has no model weights: a step that needs one is declined, with the reason
// in the console. The pickers offer no such step; a project made elsewhere can still ask.
import { defineStore } from 'pinia'
import { useLog } from '../composables/useLog.js'

export const useModelsStore = defineStore('models', () => {
  const { log } = useLog()

  async function ensureReady(ids) {
    if (!ids.length) return true
    log('This step needs learned models, which this build does not have', 'warn', 'Models')
    return false
  }

  /** Nothing to stop: no question about model files is ever open here. */
  function cancel() {}

  return { ensureReady, cancel }
})
