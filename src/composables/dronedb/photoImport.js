// Gets the photos of a dataset into a project: each group is downloaded to the project's
// folder, imported, checked, and its downloaded copies removed before the next starts.
// The list of what is left is kept with the project, so a reload, a lost connection or a
// closed tab continues where it stopped. The stores and the storage are handed in.
import { reactive } from 'vue'
import { baseName } from '../../core/dronedb/paths.js'
import { uniquePhotoNames } from '../../core/dronedb/photoNames.js'
import { msg } from '../../core/i18n/msg.js'
import { downloadUrl } from '../../core/dronedb/urls.js'
import { createDownloadQueue } from '../../utils/dronedb/downloads.js'
import { isAbort } from '../../utils/dronedb/errors.js'
import { errorFromResponse } from '../../utils/dronedb/http.js'
import { IMPORT_GROUP, importGroups } from '../../utils/dronedb/launchRules.js'

const LIST_VERSION = 1

const extensionOf = (path) => /\.[A-Za-z0-9]+$/.exec(path)?.[0] ?? ''
const sum = (photos) => photos.reduce((n, p) => n + p.size, 0)

/** The list a project starts with, from a launch record with photos. */
export function pendingList({ org, ds, photos, gcpFile }) {
  const names = uniquePhotoNames(photos.map((p) => p.path))
  return {
    version: LIST_VERSION,
    org,
    ds,
    gcpFile,
    total: photos.length,
    totalBytes: sum(photos),
    // Whether the coordinate system was looked at: once, so that a reload does not undo
    // what the user chose after it.
    crsChosen: false,
    // The paths of the group an import is running on: after a closed tab they are
    // checked, and added again when they did not arrive whole.
    importing: [],
    photos: photos.map(({ path, hash, size }, i) => ({
      path,
      hash,
      size,
      name: names.get(path),
      file: `${i}${extensionOf(path)}`,
    })),
  }
}

/**
 * @param {object} deps
 * @param {Function} deps.api from createApi()
 * @param {typeof import('../../utils/dronedb/pendingPhotos.js').pendingPhotos} deps.storage
 * @param {object} deps.library the project's photos:
 *   `current()` the open project's id; `photos()` Map path → { id, uuid, hasMeta };
 *   `storedSize(projectId, uuid)`; `add(files, datasetPhotos)` import and wait until it is
 *   saved; `remove(id)`
 * @param {(gcpText: string | null) => Promise<object | null>} [deps.chooseCrs] chooses the
 *   system of the project once all photos are in it, before the GCPs are read into it
 * @param {(file: { name: string, text: string }) => Promise<void>} deps.importGcps resolves
 *   when the user is done with the GCP import
 * @param {(message: string) => void} [deps.onError] a step that failed, for the log
 * @param {{ photos?: number, bytes?: number }} [deps.group]
 */
export function createPhotoImport({
  api,
  storage,
  library,
  importGcps,
  chooseCrs = async () => null,
  onError = () => {},
  group = IMPORT_GROUP,
}) {
  const state = reactive({
    projectId: null,
    /** 'idle' | 'downloading' | 'adding' | 'gcps' | 'failed' | 'paused' */
    phase: 'idle',
    done: 0,
    total: 0,
    bytes: 0,
    totalBytes: 0,
    /** [{ path, message }], `message` text or a catalogue message */
    failures: [],
    /** What `chooseCrs` chose for this project, or null. */
    crs: null,
  })
  let running = null
  // Of the run that goes on: every request and every step of it ends with this one.
  let controller = null

  function count(list, arrived = 0, arrivedBytes = 0) {
    state.total = list.total
    state.totalBytes = list.totalBytes
    state.done = list.total - list.photos.length + arrived
    state.bytes = list.totalBytes - sum(list.photos) + arrivedBytes
  }

  function fail(failures) {
    state.failures = failures
    state.phase = 'failed'
    return 'failed'
  }

  async function isStored(projectId, photo, record) {
    return !!record && (await library.storedSize(projectId, record.uuid)) === photo.size
  }

  // Takes the photos of `paths` that arrived whole off the list and drops the records
  // of the others, so that they are added again. → the paths that did not arrive
  async function settle(projectId, list, paths, { needsMeta = false } = {}) {
    const records = library.photos()
    const arrived = []
    const missing = []
    for (const photo of list.photos.filter((p) => paths.includes(p.path))) {
      const record = records.get(photo.path)
      if ((await isStored(projectId, photo, record)) && (!needsMeta || record.hasMeta)) arrived.push(photo)
      else {
        if (record) library.remove(record.id)
        missing.push(photo.path)
      }
    }
    list.photos = list.photos.filter((p) => !arrived.includes(p))
    list.importing = []
    await storage.write(projectId, list)
    for (const photo of arrived) await storage.remove(projectId, photo.file)
    return missing
  }

  async function download(projectId, list, photos, signal) {
    const queue = createDownloadQueue({
      api,
      files: photos.map((p) => ({
        id: p.path,
        url: downloadUrl(list.org, list.ds, p.path),
        size: p.size,
        hash: p.hash,
        sink: storage.sink(projectId, p.file),
      })),
    })
    queue.on('progress', (p) => count(list, p.doneFiles, p.loadedBytes))
    signal.addEventListener('abort', queue.cancel, { once: true })
    state.phase = 'downloading'
    try {
      return await queue.start()
    } finally {
      signal.removeEventListener('abort', queue.cancel)
    }
  }

  async function add(projectId, list, photos) {
    state.phase = 'adding'
    list.importing = photos.map((p) => p.path)
    await storage.write(projectId, list)
    const files = []
    for (const photo of photos) files.push(await storage.file(projectId, photo.file))
    // Nothing is awaited between this and the import, so no other project gets the photos.
    if (library.current() !== projectId) return null
    await library.add(files, new Map(photos.map((p, i) => [files[i], { path: p.path, hash: p.hash, name: p.name }])))
    return settle(projectId, list, list.importing)
  }

  async function readGcpList(list, signal) {
    state.phase = 'downloading'
    const response = await api(downloadUrl(list.org, list.ds, list.gcpFile), { cache: 'no-store', signal })
    if (!response.ok) throw await errorFromResponse(response)
    return response.text()
  }

  async function steps(projectId, list, signal) {
    if (list.importing.length) await settle(projectId, list, list.importing, { needsMeta: true })
    for (const photos of importGroups(list.photos, group)) {
      if (signal.aborted || library.current() !== projectId) return 'paused'
      count(list)
      const result = await download(projectId, list, photos, signal)
      if (result.cancelled || signal.aborted) return 'paused'
      if (result.failed.length)
        return fail(result.failed.map(({ id, error }) => ({ path: id, message: error.message })))
      const missing = await add(projectId, list, photos)
      if (!missing) return 'paused'
      if (missing.length) return fail(missing.map((path) => ({ path, message: msg('dronedb.download.notSaved') })))
      count(list)
    }
    if (library.current() !== projectId) return 'paused'
    // Stopped, but with nothing left to do, the list is simply finished.
    if (signal.aborted && (list.photos.length || list.gcpFile)) return 'paused'
    let gcpText = null
    if (list.gcpFile) {
      try {
        gcpText = await readGcpList(list, signal)
      } catch (error) {
        if (isAbort(error)) return 'paused'
        return fail([{ path: list.gcpFile, message: error.message }])
      }
      if (library.current() !== projectId) return 'paused'
    }
    if (!list.crsChosen) {
      state.phase = 'adding'
      const crs = await chooseCrs(gcpText)
      if (library.current() !== projectId) return 'paused'
      state.crs = crs
      list.crsChosen = true
      await storage.write(projectId, list)
    }
    if (gcpText != null) {
      state.phase = 'gcps'
      await importGcps({ name: baseName(list.gcpFile), text: gcpText })
    }
    await storage.clear(projectId)
    return 'done'
  }

  async function start(projectId) {
    controller = new AbortController()
    const { signal } = controller
    const list = await storage.read(projectId)
    if (!list) {
      if (state.projectId !== projectId) state.phase = 'idle'
      return 'none'
    }
    Object.assign(state, { projectId, failures: [], phase: 'downloading' })
    count(list)
    try {
      const outcome = await steps(projectId, list, signal)
      if (outcome === 'paused') state.phase = 'paused'
      else if (outcome === 'done') state.phase = 'idle'
      return outcome
    } catch (error) {
      // Storage full, a file that cannot be read: what is there stays for a retry.
      onError(error.message)
      return fail([{ path: '', message: error.message }])
    }
  }

  /** Continue the photos of project `projectId`; also what Retry does. */
  function run(projectId) {
    running ??= start(projectId).finally(() => {
      running = null
    })
    return running
  }

  /** Stop after what is being imported now; what arrived stays. */
  function pause() {
    controller?.abort()
    // Nothing runs behind a list of failures: closing it is all there is to do.
    if (!running && state.phase === 'failed') state.phase = 'paused'
  }

  /** Give up on the files that failed, and go on with the others. */
  async function skipFailed() {
    const projectId = state.projectId
    const list = await storage.read(projectId)
    if (!list) return 'none'
    const failed = new Set(state.failures.map((f) => f.path))
    const skipped = list.photos.filter((p) => failed.has(p.path))
    list.photos = list.photos.filter((p) => !failed.has(p.path))
    list.total -= skipped.length
    list.totalBytes -= sum(skipped)
    if (failed.has(list.gcpFile)) list.gcpFile = null
    await storage.write(projectId, list)
    for (const photo of skipped) await storage.remove(projectId, photo.file)
    return run(projectId)
  }

  /** Forget the project that was shown (another one is open). */
  function reset() {
    pause()
    Object.assign(state, { projectId: null, phase: 'idle', failures: [], crs: null })
  }

  return { state, run, pause, skipFailed, reset }
}
