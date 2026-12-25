// The photos a project still has to get from its dataset: the list, and the files that
// arrived but are not imported yet. Both live in the project's own folder (in browser
// storage or on disk), under the run journals, which no project file, copy or revision
// marker counts.
import { DATASET_PHOTOS_DIR, INTERNAL_DIR, RUNS_DIR } from '../../core/projectLayout.js'
import { ignoreMissing } from '../persistence.js'
import { getProjectDir, readJson, writeJson } from '../opfs/base.js'

// A new kind of file in this folder needs its name in isOwnFile (core/io/projectArchive.js).
const FOLDER = DATASET_PHOTOS_DIR
const LIST = 'pending.json'

async function runsDir(projectId, create) {
  const project = await getProjectDir(projectId, create)
  const internal = await project.getDirectoryHandle(INTERNAL_DIR, { create })
  return internal.getDirectoryHandle(RUNS_DIR, { create })
}

async function folder(projectId, create = true) {
  return (await runsDir(projectId, create)).getDirectoryHandle(FOLDER, { create })
}

// A file of the folder as a download sink (utils/dronedb/downloads.js).
function sinkOf(directory, name) {
  const existing = async () => {
    try {
      return await (await (await directory()).getFileHandle(name)).getFile()
    } catch (error) {
      ignoreMissing(error)
      return null
    }
  }
  return {
    size: async () => (await existing())?.size ?? 0,
    read: existing,
    async open(offset) {
      const handle = await (await directory()).getFileHandle(name, { create: true })
      const writable = await handle.createWritable({ keepExistingData: true })
      await writable.truncate(offset)
      await writable.seek(offset)
      return {
        write: (bytes) => writable.write(bytes),
        close: () => writable.close(),
        abort: () => writable.abort(),
      }
    },
  }
}

export const pendingPhotos = {
  /** The list, or null when the project waits for nothing. */
  async read(projectId) {
    try {
      return await readJson(await folder(projectId, false), LIST)
    } catch (error) {
      ignoreMissing(error)
      return null
    }
  },
  async write(projectId, list) {
    await writeJson(await folder(projectId), LIST, list)
  },
  sink: (projectId, name) => sinkOf(() => folder(projectId), name),
  /** A downloaded file, read from disk when it is used. */
  async file(projectId, name) {
    return (await (await folder(projectId)).getFileHandle(name)).getFile()
  },
  async remove(projectId, name) {
    await (await folder(projectId)).removeEntry(name).catch(ignoreMissing)
  },
  /** Drop the list and whatever is left beside it. */
  async clear(projectId) {
    try {
      await (await runsDir(projectId, false)).removeEntry(FOLDER, { recursive: true })
    } catch (error) {
      ignoreMissing(error)
    }
  },
}
