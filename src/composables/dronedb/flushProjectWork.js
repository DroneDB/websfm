// Puts the writes that are still queued on disk, before the open project is read as a
// whole: for a save, or to note how it stands after opening.
import { nextTick } from 'vue'
import { flushPersistence } from '../../utils/persistence.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { useExternalStore } from '../../stores/useExternalStore.js'
import { useLogStore } from '../../stores/useLogStore.js'

export async function flushProjectWork() {
  await Promise.all([useImagesStore().flushPendingWork(), useExternalStore().flushPendingWork()])
  await nextTick() // store watchers that schedule autosaves
  await Promise.all([flushPersistence(), useLogStore().flushNow()])
}
