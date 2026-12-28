// Every toast shown since the last reset, in its order, also those that a later one replaced:
// `shownToasts.value`, read and reset as `toasts` is, which holds what is on screen.
import { watch } from 'vue'
import { toasts } from './useToasts.js'

const shown = []
watch(
  toasts,
  (now) => {
    for (const toast of now) if (!shown.some(({ id }) => id === toast.id)) shown.push(toast)
  },
  { deep: true, flush: 'sync' },
)

export const shownToasts = {
  get value() {
    return shown
  },
  set value(list) {
    shown.length = 0
    toasts.value = list
  },
}
