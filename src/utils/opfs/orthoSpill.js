// Temporary files for the photos of an orthophoto that do not fit in its memory: one
// folder a run in the browser's own storage (websfm/tmp/, as the octree builds have
// theirs), also for a project in a folder on disk. The page names the folder and removes
// it when the run ends, however it ends; what a closed tab leaves goes with the octree
// builds' when a project is opened (reconstruction.js pruneLodFiles), which leaves the
// folders of running steps alone by the lock held here.

import { getRoot } from './base.js'
import { lodBuildLock } from './reconstruction.js'
import { holdLock } from '../heldLock.js'
import { openSyncAccess } from './syncAccess.js'

const tmpRoot = async () => (await getRoot()).getDirectoryHandle('tmp', { create: true })

/** On the page: → { name, remove() } for one run. */
export function orthoSpillFolder(id = crypto.randomUUID()) {
  const name = `ortho-${id}`
  const release = holdLock(lodBuildLock(name))
  return {
    name,
    // A worker that was ended keeps its files locked until it is gone, a moment later: then
    // the folder is tried again. One still locked after `timeoutMs` waits for the next open.
    async remove({ timeoutMs = 5000 } = {}) {
      const until = Date.now() + timeoutMs
      try {
        for (let wait = 5; ; wait = Math.min(200, 2 * wait)) {
          try {
            await (await tmpRoot()).removeEntry(name, { recursive: true })
            return true
          } catch (err) {
            if (err?.name === 'NotFoundError') return true
            if (Date.now() >= until) return false
          }
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
      } finally {
        release()
      }
    },
  }
}

/** In a worker: the folder as orthoPhotos.js's `spill`. The handle of a photo is its file's
 *  name, which any worker of the run reads. */
export function orthoSpill(name) {
  let dir = null
  const folder = () => (dir ??= tmpRoot().then((tmp) => tmp.getDirectoryHandle(name, { create: true })))
  return {
    async write(mi, bytes) {
      const file = `${mi}.rgb`
      const handle = await openSyncAccess(await (await folder()).getFileHandle(file, { create: true }))
      try {
        handle.truncate(0)
        if (handle.write(bytes, { at: 0 }) !== bytes.byteLength) throw new Error('the file is not complete')
      } finally {
        handle.close()
      }
      return file
    },
    async read(file) {
      const handle = await (await folder()).getFileHandle(file)
      return new Uint8Array(await (await handle.getFile()).arrayBuffer())
    },
  }
}
