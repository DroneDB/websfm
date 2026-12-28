// Storage availability, the project index, app-level JSON, project records, the
// whole-project walk, binary documents and directory-handle utilities.
import { expectWrites, trackPersistence, persistenceLock, ignoreMissing } from '../persistence.js'
import {
  getProjectDir,
  getRoot,
  isStorageFull,
  moveFile,
  projectRoots,
  readJson,
  removeFileIn,
  writeBin,
  writeFileIn,
  writeJson,
} from './base.js'
import { deleteProducts } from './products.js'
import { isOtherFormat, projectFormatProblem } from '../../core/projectFormat.js'
import { userError } from '../../core/i18n/msg.js'
import { isFolderProject } from '../../core/io/folderProject.js'
import {
  INCOMING_DIR,
  ProjectFileError,
  isComputedFile,
  isOwnFile,
  isProjectEntry,
} from '../../core/io/projectArchive.js'

// ── Availability ─────────────────────────────────────────────────────────────

export async function isAvailable() {
  try {
    await navigator.storage.getDirectory()
    return true
  } catch {
    return false
  }
}

export async function requestDurable() {
  return navigator.storage.persist()
}

// OPFS defaults to *best-effort* storage: the browser is free to evict the whole
// origin under disk pressure, taking a project's images, matches and depth maps
// with it — and a blob: URL held across a long run then fails with
// ERR_FILE_NOT_FOUND rather than reporting anything. Requesting persistence
// promotes the bucket so nothing is evicted without the user asking.
//
// Called on project create/open (opening a project is the point at which the user
// has committed to storing data), and memoized: the answer cannot change without
// a user action, Chromium decides it silently from engagement heuristics, and
// Firefox *prompts* — re-asking every project switch would re-prompt.
let durableRequest = null
export function ensureDurableStorage() {
  durableRequest ??= (async () => {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return { supported: false, durable: false }
    try {
      // persisted() first: a granted bucket must not be re-requested (Firefox
      // treats persist() as a permission request and would prompt again).
      if (await navigator.storage.persisted()) return { supported: true, durable: true, alreadyGranted: true }
      return { supported: true, durable: await navigator.storage.persist() }
    } catch (err) {
      return { supported: true, durable: false, error: err?.message ?? String(err) }
    }
  })()
  return durableRequest
}

export async function getQuota() {
  return navigator.storage.estimate()
}

// ── Index (project list) ──────────────────────────────────────────────────────

// `index.json`, and the same again in `index.backup.json` once it is written: what the
// projects' own files do not say (whose a project is, its dataset, its folder) is nowhere else.
const INDEX = 'index.json'
const INDEX_BACKUP = 'index.backup.json'
const INDEX_ASIDE = 'index.unreadable.json'

/** The saved list, or null when there is none yet. Throws when it is there and cannot be read,
 *  which is not the same as no projects (recoverIndex). */
export async function readIndex() {
  const root = await getRoot()
  let handle
  try {
    handle = await root.getFileHandle(INDEX)
  } catch (error) {
    ignoreMissing(error)
    return null
  }
  const data = JSON.parse(await (await handle.getFile()).text())
  if (!Array.isArray(data?.projects)) throw new Error('it holds no list')
  return data
}

// The project store tracks the complete locked read/merge/write transaction.
// Retrying a bare index snapshot would overwrite edits from another tab.
export async function writeIndex(data) {
  const root = await getRoot()
  try {
    await writeJson(root, INDEX, data)
  } catch (error) {
    if (!isStorageFull(error) || !(await freeReserve(root))) throw error
    await writeJson(root, INDEX, data)
  }
  await writeJson(root, INDEX_BACKUP, data).catch(() => {})
  await keepReserve(root).catch(() => {})
}

// Room for the list on a storage that takes nothing more: deleting a project and moving one to
// a folder are the ways out of it, and both end with a new list.
const INDEX_RESERVE = 'index.reserve'
const RESERVE_BYTES = 2 ** 20
async function keepReserve(root) {
  try {
    if ((await (await root.getFileHandle(INDEX_RESERVE)).getFile()).size) return
  } catch (error) {
    ignoreMissing(error)
  }
  await writeBin(root, INDEX_RESERVE, new Uint8Array(RESERVE_BYTES))
}
// → whether there was any.
async function freeReserve(root) {
  try {
    await root.removeEntry(INDEX_RESERVE)
    return true
  } catch {
    return false
  }
}

/**
 * The list of projects where `index.json` cannot be read: its last copy, without the projects
 * of the browser's storage that are gone, and with those that it does not know, as their own
 * document describes them.
 * → { index, kept, unknown }: `kept`, whether the bytes of the damaged file are out of the way,
 *   so that a new list may be written over it; `unknown`, the folders that say nothing of
 *   their project
 */
export async function recoverIndex() {
  const root = await getRoot()
  const backup = await readJson(root, INDEX_BACKUP)
  const listed = Array.isArray(backup?.projects) ? backup.projects : []
  const known = new Set(listed.map((p) => p.id))
  const folders = await root.getDirectoryHandle('projects', { create: true })
  const here = new Set()
  const found = []
  const unknown = []
  for await (const [id, handle] of folders.entries()) {
    if (handle.kind !== 'directory') continue
    here.add(id)
    if (known.has(id)) continue
    const data = await readJson(handle, 'project.json')
    if (data?.id !== id) unknown.push(id)
    else {
      // The project document is the entry of the list with the photos and the format.
      // eslint-disable-next-line no-unused-vars
      const { images, imageGroups, detectRun, formatVersion, newestAppVersion, ...entry } = data
      found.push(entry)
    }
  }
  return {
    index: {
      version: 1,
      lastOpenedId: backup?.lastOpenedId ?? null,
      projects: [...listed.filter((p) => isFolderProject(p) || here.has(p.id)), ...found],
    },
    kept: await setIndexAside(root),
    unknown,
  }
}

async function setIndexAside(root) {
  try {
    const bytes = await (await (await root.getFileHandle(INDEX)).getFile()).arrayBuffer()
    // An empty one is of a tab that died before its first write.
    if (bytes.byteLength) await writeBin(root, INDEX_ASIDE, bytes)
    return true
  } catch {
    return false
  }
}

// ── App-level (non-project) JSON ──────────────────────────────────────────────
// Files in the `websfm/` root that belong to the installation rather than to a
// project — today just `core/crs.js`'s fetched-proj4-definition cache. Exposed so
// that cache goes through the same per-path write queue as everything else
// instead of hand-rolling its own createWritable (which raced itself whenever two
// unknown CRS codes resolved at once, and swallowed the swap-file error).

export async function readAppJson(filename) {
  const root = await getRoot()
  return readJson(root, filename)
}

export async function writeAppJson(filename, data) {
  return trackPersistence('writeAppJson:' + String(filename), async () => {
    const root = await getRoot()
    await writeJson(root, filename, data)
  })
}

// ── Datum grids ──────────────────────────────────────────────────────────────
// Grid shift files the user loaded for a CRS (core/crs.js addDatumGrid), in
// `websfm/datum-grids/`, one file per grid under the name its definitions give in
// `+nadgrids` (encoded, so a name is always one file name). App-wide: a grid serves
// every project in its area. Readable from a worker, which loads them itself.
const GRID_DIR = 'datum-grids'
const gridFile = (name) => encodeURIComponent(name)
async function gridDir(create) {
  const root = await getRoot()
  try {
    return await root.getDirectoryHandle(GRID_DIR, { create })
  } catch (error) {
    if (!create && error?.name === 'NotFoundError') return null
    throw error
  }
}

/** A stored grid's bytes (ArrayBuffer), or null. */
export async function readDatumGrid(name) {
  const dir = await gridDir(false)
  if (!dir) return null
  try {
    return await (await (await dir.getFileHandle(gridFile(name))).getFile()).arrayBuffer()
  } catch (error) {
    if (error?.name === 'NotFoundError') return null
    throw error
  }
}

export async function writeDatumGrid(name, bytes) {
  return trackPersistence('writeDatumGrid:' + String(name), async () => {
    await writeFileIn(await gridDir(true), gridFile(name), bytes)
  })
}

/** The stored grids: [{ name, bytes }]. */
export async function listDatumGrids() {
  const dir = await gridDir(false)
  if (!dir) return []
  const out = []
  for await (const [file, handle] of dir.entries()) {
    if (handle.kind !== 'file') continue
    out.push({ name: decodeURIComponent(file), bytes: (await handle.getFile()).size })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export async function removeDatumGrids() {
  const root = await getRoot()
  await root.removeEntry(GRID_DIR, { recursive: true }).catch((error) => {
    if (error?.name !== 'NotFoundError') throw error
  })
}

// ── Project ───────────────────────────────────────────────────────────────────

export async function readProject(projectId) {
  try {
    const dir = await getProjectDir(projectId)
    return readJson(dir, 'project.json')
  } catch {
    return null
  }
}

// project.json has two writers: the images store rewrites it whole from memory,
// and the projects store changes the name or CRS. One lock per project serialises
// them, and updateProject reads inside it, so a rename never writes back an image
// list that a concurrent sync has already replaced.
// The document is written as it is given: stamping a format onto one that states none
// would pass a project of another format off as this one's.
export async function writeProject(projectId, data) {
  return trackPersistence('writeProject:' + String(projectId), () =>
    persistenceLock(`project:${projectId}`, async () => {
      const dir = await getProjectDir(projectId, true)
      await writeJson(dir, 'project.json', data)
    }),
  )
}

// Read-modify-write: `update(data)` returns the new document. False when there is
// no project.json to update, or it is of another format, which is never written to.
export async function updateProject(projectId, update) {
  return trackPersistence('updateProject:' + String(projectId), () =>
    persistenceLock(`project:${projectId}`, async () => {
      const dir = await getProjectDir(projectId)
      const data = await readJson(dir, 'project.json')
      if (!data || isOtherFormat(data)) return false
      await writeJson(dir, 'project.json', update(data))
      return true
    }),
  )
}

// Remove the project's OPFS tree. A folder-backed project has none — its files
// are on the user's disk, and deleting them is not ours to do (the store forgets
// the project instead and says so). This is why the check is here rather than at
// the call site: every path into deletion has to obey it.
export async function deleteProject(projectId) {
  return trackPersistence('deleteProject:' + String(projectId), async () => {
    if (projectRoots.has(projectId)) return
    const root = await getRoot()
    const projects = await root.getDirectoryHandle('projects', { create: true })
    await projects.removeEntry(projectId, { recursive: true }).catch(ignoreMissing)
  })
}

// Empty a folder WebSfM filled itself (a project file unpacked into a folder that
// was empty, whose unpack failed). Never called on a folder that held anything before.
export async function clearDirectory(dirHandle) {
  const names = []
  for await (const name of dirHandle.keys()) names.push(name)
  for (const name of names) await dirHandle.removeEntry(name, { recursive: true }).catch(ignoreMissing)
}

// Delete the OPFS tree regardless of any registered folder root — used by the
// OPFS→folder migration once the copy has been verified, where the source is
// known to be the OPFS tree even though the root is by then re-registered.
export async function deleteOpfsProjectTree(projectId) {
  return trackPersistence('deleteOpfsProjectTree:' + String(projectId), async () => {
    const root = await getRoot()
    const projects = await root.getDirectoryHandle('projects', { create: true })
    await projects.removeEntry(projectId, { recursive: true }).catch(ignoreMissing)
  })
}

// ── Whole-project file walk / write ───────────────────────────────────────────
// The per-project directory IS the project format: `project.json` + the sidecar
// trees below. These two helpers treat it as one opaque tree, which is what lets
// a project be zipped into a `.websfm` file (core/io/projectArchive.js) and, in
// future, copied between storage backends — without either of them knowing what
// any individual file means.
//
// `walkProjectFiles` yields `{ relPath, file, handle }` depth-first, `relPath` always
// '/'-joined and relative to the project dir. `skip(relPath, kind)` is consulted
// for both files and directories, so skipping a directory prunes the subtree
// (that is what makes "exclude derived data" cheap rather than a per-file test).

// Chromium's swap file for a write in progress (`<name>.crswap`, renamed over the
// file when the write closes): never project data, and gone a moment later. A file
// removed while the walk runs is skipped too, so a walk during writes neither counts
// nor copies what is not there.
const isSwapFile = (name) => name.endsWith('.crswap')
async function* walkDir(dir, prefix, skip) {
  for await (const [name, handle] of dir) {
    const relPath = prefix ? `${prefix}/${name}` : name
    if (skip?.(relPath, handle.kind)) continue
    if (handle.kind === 'directory') yield* walkDir(handle, relPath, skip)
    else if (!isSwapFile(name)) {
      let file
      try {
        file = await handle.getFile()
      } catch (err) {
        ignoreMissing(err)
        continue
      }
      yield { relPath, file, handle }
    }
  }
}

export async function* walkProjectFiles(projectId, { skip = null } = {}) {
  let dir
  try {
    dir = await getProjectDir(projectId)
  } catch {
    return // no such project — an empty walk, matching the "absence is empty" convention
  }
  yield* walkDir(dir, '', skip)
}

// ── Binary documents as one unit (the .websfm save, utils/projectFile.js) ─────
// A binary document (binaryDocument.js) is a metadata file plus the generation files
// it names, and a save replaces the metadata and then collects the old generation.
// A walk taken minutes earlier can therefore pair one save's metadata with another's
// files. The project file archives each document as a unit instead: under the lock
// its readers and writers hold (so no save commits or collects meanwhile), it reads
// the metadata and the files that metadata names.
//
// `binaryDocumentLockKey(projectId, relPath)` → the lock of the document whose metadata
// is at `relPath`, or null when `relPath` is not one. `binaryDocumentOf(relPath)` → the
// metadata path a generation file (`<doc>.<generation>.<key>.bin`) belongs to, or null.
const BINARY_DOCUMENTS = [
  { re: /^reconstruction\/reconstruction\.json$/, lock: (id) => `reconstruction:${id}` },
  { re: /^matches\/matches\.json$/, lock: (id) => `matches:${id}` },
  { re: /^products\/([^/]+)\.json$/, lock: (id, m) => `product:${id}:${m[1]}` },
]

export function binaryDocumentLockKey(projectId, relPath) {
  for (const { re, lock } of BINARY_DOCUMENTS) {
    const m = re.exec(String(relPath))
    if (m) return lock(projectId, m)
  }
  return null
}

export function binaryDocumentOf(relPath) {
  const m = /^(.+?\.json)\.[^/]+\.bin$/.exec(String(relPath))
  return m && binaryDocumentLockKey('', m[1]) ? m[1] : null
}

/** Run `work` under the lock of the binary document at `relPath` (see above). */
export function withBinaryDocumentLock(projectId, relPath, work) {
  const key = binaryDocumentLockKey(projectId, relPath)
  if (!key) throw new Error(`not a binary document: ${relPath}`)
  return persistenceLock(key, work)
}

/** The project file at `relPath` ('/'-joined) as a File snapshot, or null when absent. */
export async function getProjectFile(projectId, relPath) {
  const parts = String(relPath).split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`unsafe project path "${relPath}"`)
  try {
    let dir = await getProjectDir(projectId)
    for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part)
    return await (await dir.getFileHandle(parts[parts.length - 1])).getFile()
  } catch (error) {
    if (error?.name === 'NotFoundError' || error?.name === 'TypeMismatchError') return null
    throw error
  }
}

/**
 * Remove the project file at `relPath` ('/'-joined; Project Settings ▸ Check files). A binary
 * part goes under its document's lock, so it never races a save of that document; a
 * file already gone is not an error.
 */
export async function removeProjectFile(projectId, relPath) {
  const parts = String(relPath).split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`unsafe project path "${relPath}"`)
  const remove = async () => {
    let dir = await getProjectDir(projectId)
    try {
      for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part)
    } catch (error) {
      return ignoreMissing(error)
    }
    await removeFileIn(dir, parts[parts.length - 1])
  }
  return trackPersistence('removeProjectFile:' + String(projectId) + ':' + relPath, () =>
    binaryDocumentOf(relPath) ? withBinaryDocumentLock(projectId, binaryDocumentOf(relPath), remove) : remove(),
  )
}

// Remove only artifacts that are safe to regenerate. Source images,
// keypoints/matches, masks, sparse/dense clouds, GCPs, and imports are retained.
// This is also the exact set omitted by "exclude cached/derived data" archives.
export async function deleteProjectDerived(projectId) {
  return trackPersistence('deleteProjectDerived:' + String(projectId), async () => {
    const dir = await getProjectDir(projectId)
    for (const name of ['images-derived', 'depthmaps']) {
      await dir.removeEntry(name, { recursive: true }).catch(ignoreMissing)
    }
    await deleteProducts(projectId)
  })
}

// Write one file at `relPath` inside the project dir, creating intermediate
// directories. `data` is anything createWritable() accepts (Blob / ArrayBuffer /
// TypedArray / string). Rejects traversal outside the project dir — `relPath`
// can come from a zip entry name, which is attacker-controlled data.
export async function writeProjectFile(projectId, relPath, data) {
  return trackPersistence('writeProjectFile:' + String(projectId) + ':' + String(relPath), async () => {
    const dir = await getProjectDir(projectId, true)
    await writeFileAt(dir, relPath, data)
  })
}

// ── Directory-handle utilities (folder-backed projects / migration) ───────────
// These take a raw FileSystemDirectoryHandle rather than a project id, because
// migration has to hold BOTH roots at once — the registry can only name one.

export async function writeFileAt(dirHandle, relPath, data) {
  return trackPersistence('writeFileAt:' + String(relPath), () => putFileAt(dirHandle, relPath, data))
}

async function putFileAt(dirHandle, relPath, data) {
  const parts = String(relPath)
    .split('/')
    .filter((p) => p !== '' && p !== '.')
  if (!parts.length || parts.some((p) => p === '..')) {
    throw new Error(`writeFileAt: unsafe path "${relPath}"`)
  }
  let dir = dirHandle
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true })
  await writeFileIn(dir, parts[parts.length - 1], data)
}

export async function readJsonAt(dirHandle, filename) {
  return readJson(dirHandle, filename)
}

export async function dirIsEmpty(dirHandle) {
  for await (const _ of dirHandle.keys()) return false // eslint-disable-line no-unused-vars
  return true
}

// The raw OPFS location of a project, ignoring any registered folder root. Only
// migration needs this — everything else must go through getProjectDir so it
// honours the backend the project is actually on.
export async function getOpfsProjectDir(projectId, create = false) {
  const root = await getRoot()
  const projects = await root.getDirectoryHandle('projects', { create: true })
  return projects.getDirectoryHandle(projectId, { create })
}

// Copy every file under `from` into `to`, preserving the layout. Returns
// { files, bytes }. Verified by the caller (byte totals) before it deletes the
// source — a half-copied project must never be the only copy. A copy that fails is the
// caller's to undo, so it is no failed save: a Retry would copy for nobody.
export async function copyTree(from, to, { onProgress = null, skip = null } = {}) {
  const copy = async () => {
    let files = 0
    let bytes = 0
    for await (const { relPath, file } of walkDir(from, '', skip)) {
      await putFileAt(to, relPath, file)
      files++
      bytes += file.size
      onProgress?.({ files, bytes, label: relPath })
    }
    return { files, bytes }
  }
  return expectWrites(copy())
}

// Total file count + byte size of a tree, for verifying a copy.
export async function measureTree(dirHandle, { skip = null } = {}) {
  let files = 0
  let bytes = 0
  for await (const { file } of walkDir(dirHandle, '', skip)) {
    files++
    bytes += file.size
  }
  return { files, bytes }
}

// A small picture of the project's 3D view, for the project list
// (composables/useProjectPreview.js). Not part of the project document: a project
// without one simply shows none.
export const PREVIEW_FILE = 'preview.jpg'
export async function saveProjectPreview(projectId, blob) {
  await writeFileIn(await getProjectDir(projectId, true), PREVIEW_FILE, blob)
}
// The picture in a project's directory (getProjectDir, or the folder the list may read),
// or null.
export async function loadProjectPreview(dir) {
  try {
    return await (await dir.getFileHandle(PREVIEW_FILE)).getFile()
  } catch {
    return null
  }
}

// ── Large sources ────────────────────────────────────────────────────────────
// A source is a Blob, or anything with `stream()` (a file read in ranges from a
// server): the latter is written chunk by chunk, never gathered in memory.

async function writeSourceAt(dirHandle, relPath, source, { signal = null } = {}) {
  signal?.throwIfAborted()
  if (source instanceof Blob || ArrayBuffer.isView(source) || typeof source === 'string')
    return writeFileAt(dirHandle, relPath, source)
  const parts = safeParts(relPath)
  const dir = await subDirectory(dirHandle, parts.slice(0, -1), true)
  const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true })
  const writable = await handle.createWritable()
  try {
    const reader = source.stream().getReader()
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      await writable.write(value)
    }
    await writable.close()
  } catch (error) {
    await writable.abort?.().catch(() => {})
    throw error
  }
}

/** writeProjectFile for a source that may be read in ranges (see above). */
export async function writeProjectSource(projectId, relPath, source, options) {
  return writeSourceAt(await getProjectDir(projectId, true), relPath, source, options)
}

function safeParts(relPath) {
  const parts = String(relPath).split('/')
  if (parts.some((p) => !p || p === '.' || p === '..')) throw new Error(`unsafe project path "${relPath}"`)
  return parts
}

async function subDirectory(dirHandle, parts, create = false) {
  let dir = dirHandle
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create })
  return dir
}

// ── Unpacking into a project ─────────────────────────────────────────────────
// A project file is unpacked into `.websfm-incoming/` inside the project's folder and
// takes the place of what is there only once all of it has arrived, so a failed or
// cancelled unpack leaves the local copy as it was. `commit` writes the marker that
// says so; from then on the swap is finished however often it is interrupted
// (finishStagedProject, also called when the project is next opened).

const MARKER = 'ready.json'
const STAGED_FILES = 'files'

const incomingLock = (projectId) => `incoming:${projectId}`

const optionalDirectory = async (dirHandle, name) => {
  try {
    return await dirHandle.getDirectoryHandle(name)
  } catch (error) {
    ignoreMissing(error)
    return null
  }
}

/**
 * The project.json of a replacement that was committed in the folder `dirHandle` and not
 * finished, or null. The swap takes project.json away first and brings the new one last,
 * so in between the folder has none and still is the project's.
 */
export async function interruptedReplacement(dirHandle) {
  const incoming = await optionalDirectory(dirHandle, INCOMING_DIR)
  if (!incoming || !(await readJson(incoming, MARKER))) return null
  const files = await optionalDirectory(incoming, STAGED_FILES)
  return files && readJson(files, 'project.json')
}

/** Start unpacking into project `projectId`; what an earlier, unfinished unpack left is removed. */
export async function stageProject(projectId) {
  const dir = await getProjectDir(projectId, true)
  await dir.removeEntry(INCOMING_DIR, { recursive: true }).catch(ignoreMissing)
  const incoming = await dir.getDirectoryHandle(INCOMING_DIR, { create: true })
  const files = await incoming.getDirectoryHandle(STAGED_FILES, { create: true })
  const read = async (relPath) => {
    const parts = safeParts(relPath)
    try {
      const parent = await subDirectory(files, parts.slice(0, -1))
      return await (await parent.getFileHandle(parts[parts.length - 1])).getFile()
    } catch (error) {
      ignoreMissing(error)
      return null
    }
  }
  return {
    write: (relPath, source, options) => writeSourceAt(files, relPath, source, options),
    read,
    /**
     * `replace`: clear the project first, but for the files of `keep` (relPaths).
     * `later`: files written into the project after the unpack (relPaths).
     * `patch`: what finishStagedProject hands to `apply` for the project list.
     *
     * In a folder on the user's disk, a file that is not the project's but has the name
     * of one that would be written stops it here (ProjectFileError 'occupied', `path`), before
     * anything is changed: such a file is never overwritten, moved or renamed.
     */
    commit: async ({ replace = false, keep = [], later = [], patch = null } = {}) => {
      if (projectRoots.has(projectId)) {
        const paths = [...later]
        for await (const { relPath } of walkDir(files, '', null)) paths.push(relPath)
        const own = replace ? await ownFileRule(dir) : () => false
        for (const path of paths)
          if (!own(path) && !isComputedFile(path) && (await isTaken(dir, path)))
            throw Object.assign(
              new ProjectFileError(
                'occupied',
                `the project's folder holds a file "${path}" that is not part of the project, and the project needs ` +
                  'this name. Nothing was changed. Move or rename that file, then open the project file again.',
              ),
              { path },
            )
      }
      await writeJson(incoming, MARKER, { replace, keep, patch, cleared: false })
    },
    discard: () => dir.removeEntry(INCOMING_DIR, { recursive: true }).catch(ignoreMissing),
  }
}

// Which files of `dir` WebSfM wrote for the project that is there now (by its photos).
async function ownFileRule(dir) {
  const project = await readJson(dir, 'project.json')
  const photoIds = new Set((project?.images ?? []).map((image) => image.uuid))
  return (relPath) => isOwnFile(relPath, photoIds)
}

// Whether something, a file or a folder, stands where the file `relPath` would be written.
async function isTaken(dir, relPath) {
  const parts = safeParts(relPath)
  try {
    await (await subDirectory(dir, parts.slice(0, -1))).getFileHandle(parts[parts.length - 1])
    return true
  } catch (error) {
    if (error?.name === 'TypeMismatchError') return true
    ignoreMissing(error)
    return false
  }
}

// Remove everything of a project in browser storage, but for the files of `keep`.
async function clearProjectEntries(dir, keep) {
  const names = []
  for await (const name of dir.keys()) names.push(name)
  for (const name of names) {
    if (name === INCOMING_DIR) continue
    const kept = [...keep].filter((path) => path.startsWith(`${name}/`))
    if (!kept.length) {
      await dir.removeEntry(name, { recursive: true }).catch(ignoreMissing)
      continue
    }
    const sub = await dir.getDirectoryHandle(name)
    const inside = []
    for await (const child of sub.keys()) inside.push(child)
    for (const child of inside) {
      if (!keep.has(`${name}/${child}`)) await sub.removeEntry(child, { recursive: true }).catch(ignoreMissing)
    }
  }
}

// The same in a folder on the user's disk, which may hold other files at its top and in
// the folders WebSfM uses: only the files it wrote go, and the folders this empties.
async function clearOwnFiles(dir, keep) {
  const own = await ownFileRule(dir)
  // Only internal/ has folders in it.
  const skip = (relPath, kind) =>
    kind === 'directory' && (relPath.includes('/') ? !relPath.startsWith('internal/') : !isProjectEntry(relPath))
  const paths = []
  for await (const { relPath } of walkDir(dir, '', skip)) if (own(relPath) && !keep.has(relPath)) paths.push(relPath)
  // project.json last: it says which photos are the project's, so a clearing that was
  // interrupted still knows it when it runs again.
  paths.sort((a, b) => (a === 'project.json') - (b === 'project.json'))
  const folders = new Set()
  for (const relPath of paths) {
    const parts = safeParts(relPath)
    const name = parts.pop()
    await removeFileIn(await subDirectory(dir, parts), name)
    for (let n = parts.length; n > 0; n--) folders.add(parts.slice(0, n).join('/'))
  }
  for (const path of [...folders].sort((a, b) => b.length - a.length)) {
    const parts = path.split('/')
    const name = parts.pop()
    const parent = await subDirectory(dir, parts)
    if (await dirIsEmpty(await parent.getDirectoryHandle(name))) await parent.removeEntry(name).catch(ignoreMissing)
  }
}

/**
 * Finish a committed unpack: clear, move the files into place, then `apply(patch)`
 * updates the project list, and the staging folder goes last. → true when there was one.
 */
export async function finishStagedProject(projectId, apply) {
  return persistenceLock(incomingLock(projectId), async () => {
    let dir
    try {
      dir = await getProjectDir(projectId)
    } catch (error) {
      ignoreMissing(error)
      return false
    }
    const incoming = await optionalDirectory(dir, INCOMING_DIR)
    const marker = incoming && (await readJson(incoming, MARKER))
    if (!marker) return false
    // A replacement that another version left waiting: nothing is cleared or moved for it.
    const waiting = await optionalDirectory(incoming, STAGED_FILES)
    const document = waiting && (await readJson(waiting, 'project.json'))
    if (document && isOtherFormat(document)) throw userError(projectFormatProblem(document))
    if (marker.replace && !marker.cleared) {
      const clear = projectRoots.has(projectId) ? clearOwnFiles : clearProjectEntries
      await clear(dir, new Set(marker.keep))
      // Said before the first file moves in: clearing again would take the moved ones.
      await writeJson(incoming, MARKER, { ...marker, cleared: true })
    }
    const files = await incoming.getDirectoryHandle(STAGED_FILES, { create: true })
    const staged = []
    for await (const { relPath } of walkDir(files, '', null)) staged.push(relPath)
    // project.json last: until then the folder does not pass for a whole project.
    staged.sort((a, b) => (a === 'project.json') - (b === 'project.json'))
    for (const relPath of staged) {
      const parts = safeParts(relPath)
      const name = parts.pop()
      const from = await subDirectory(files, parts)
      const to = await subDirectory(dir, parts, true)
      try {
        await moveFile(from, name, to, name, { copy: false })
      } catch (error) {
        if (error?.name === 'NotFoundError') throw error
        // No move on this storage: the copy is written from the file, not from memory.
        await writeFileIn(to, name, await (await from.getFileHandle(name)).getFile())
        await removeFileIn(from, name)
      }
    }
    await apply?.(marker.patch)
    await dir.removeEntry(INCOMING_DIR, { recursive: true }).catch(ignoreMissing)
    return true
  })
}
