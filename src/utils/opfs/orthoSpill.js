// Temporary files for the photos of an orthophoto that do not fit in its memory: one
// folder a run in the browser's own storage (websfm/tmp/, as the octree builds have
// theirs), also for a project in a folder on disk. The page names the folder and removes
// it when the run ends, however it ends; what a closed tab leaves goes with the octree
// builds' when a project is opened (reconstruction.js pruneLodFiles), which leaves the
// folders of running steps alone by the lock held here.

import { getRoot } from './base.js'
import { lodBuildLock } from './reconstruction.js'
import { holdLock, whenLockFree, whileSharingLock } from '../heldLock.js'
import { ignoreMissing } from '../persistence.js'
import { openSyncAccess } from './syncAccess.js'

const tmpRoot = async () => (await getRoot()).getDirectoryHandle('tmp', { create: true })

// Shared by every write of the run, from before its file is open until it is closed. Held
// alone, no file is open and none can be.
const writing = (name) => `ortho-write:${name}`
// Against a hang only: a write is one photo, well under a second on a slow disk. The folder
// of one that never ends waits for the next prune.
const WRITE_LIMIT_MS = 10_000

/** On the page: → { name, close(), remove() } for one run. */
export function orthoSpillFolder(id = crypto.randomUUID()) {
  const name = `ortho-${id}`
  const releaseFolder = holdLock(lodBuildLock(name))
  let closed = null
  let releaseWrites = () => {}
  return {
    name,
    // No write starts from now on. → once the last one has closed its file. A worker is ended
    // after that and not before: the browser lets go of the files of an ended worker at a time
    // that nothing tells, in Firefox also after it has let go of the worker's locks.
    close: () =>
      (closed ??= new Promise((resolve, reject) => {
        const signal = AbortSignal.timeout(WRITE_LIMIT_MS)
        const hold = () => {
          resolve()
          return new Promise((release) => (releaseWrites = release))
        }
        whenLockFree(writing(name), hold, { signal }).catch(reject)
      })),
    // → whether the folder is gone.
    async remove() {
      try {
        await this.close()
        await (await tmpRoot()).removeEntry(name, { recursive: true }).catch(ignoreMissing)
        return true
      } catch {
        return false
      } finally {
        releaseWrites()
        releaseFolder()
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
    write: (mi, bytes) =>
      whileSharingLock(writing(name), async () => {
        const file = `${mi}.rgb`
        const handle = await openSyncAccess(await (await folder()).getFileHandle(file, { create: true }))
        try {
          handle.truncate(0)
          if (handle.write(bytes, { at: 0 }) !== bytes.byteLength) throw new Error('the file is not complete')
        } finally {
          handle.close()
        }
        return file
      }),
    async read(file) {
      const handle = await (await folder()).getFileHandle(file)
      return new Uint8Array(await (await handle.getFile()).arrayBuffer())
    },
  }
}
