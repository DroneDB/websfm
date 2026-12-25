// The `.websfm` project file — pure rules only (no OPFS, no zip library, no DOM).
// The I/O half lives in `utils/projectFile.js`.
//
// Format: a plain ZIP whose entries are the project directory VERBATIM
// (`project.json`, `images/…`, `matches/…`, `recon.*.bin`, …) plus one extra
// root `manifest.json`. Being "just a zip of the project dir" is the whole
// design: there is no second format to keep in sync, an archive is inspectable
// with any unzip tool, and a folder-backed project on disk is byte-identical to
// what an archive contains.
//
// The manifest is the only thing the archive adds. It exists so an import can
// (a) recognise the file before writing anything, (b) refuse an archive from a
// newer app, and (c) name the project without first parsing `project.json`.

import { formatBytes } from '../formatBytes.js'
import { parseVersionName } from '../documentHistory.js'
import {
  DATASET_PHOTOS_DIR,
  DATA_DIR,
  DATA_DOCUMENTS,
  INTERNAL_DIR,
  LOG_NAME,
  MOVED_DOCUMENTS,
  RECONSTRUCTION_DIR,
  RUNS_DIR,
  isLogPath,
} from '../projectLayout.js'

export const PROJECT_ARCHIVE_FORMAT = 'websfm-project'
export const PROJECT_ARCHIVE_VERSION = 1
export const PROJECT_ARCHIVE_EXT = '.websfm'
export const MANIFEST_NAME = 'manifest.json'
// The document a project file kept in a dataset adds (core/dronedb/projectSummary.js).
export const DATASET_DOCUMENT_PATH = `${DATA_DIR}/dronedb.json`
// Where a project file is unpacked inside the project's folder before it takes the
// place of what is there (utils/opfs/projects.js); never part of a project.
export const INCOMING_DIR = '.websfm-incoming'

// Why a project file cannot be written or opened. `code` is what a caller shows its
// own words for: 'changed' (a file changed while it was saved), 'newer-format',
// 'newer-build', 'not-project', 'invalid', 'exists' (a local copy is there already),
// 'occupied' (a file that is not the project's has the name of one of its files).
export class ProjectFileError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ProjectFileError'
    this.code = code
  }
}

// Never archived. The dev-console stream is a record of a *session*, not project
// data — it is often the largest text file in the tree and means nothing in
// another browser.
// internal/log.ndjson from format version 3 (core/projectLayout.js), at the top before; its
// moved-aside segments (internal/log-0001.ndjson …) too (isLogPath).
export const ARCHIVE_EXCLUDE = ['internal/log.ndjson', 'log.ndjson', 'log.json']
// The copies a format migration keeps (utils/opfs/formatMigration.js) undo it in this
// browser only: the archived documents are already in the new format.
const MIGRATION_LEFTOVER = /(^|\/)format-migration\.json$|\.v\d+\.bak$|^internal\/backups\//

// ── What is the project's own in its folder ──────────────────────────────────
// A project may live in a folder on the user's disk that holds other files too, at its
// top or inside a folder WebSfM uses. What leaves this computer without the user looking
// at it (a project file in a dataset) holds only what is listed here
// (docs/project-format.md): a new kind of project file needs its line.

// The folders: `files` are the names of their documents and binary parts; `photos` says
// that a file is named after the photo it belongs to (`<uuid>`, `<uuid>.base.png`), and
// `computed` that WebSfM worked these files out.
const documents = (names) =>
  new RegExp(`^(${names.map((n) => n.replace(/\.json$/, '')).join('|')})(\\.unreadable)?\\.json$`)
const PROJECT_FOLDERS = new Map([
  [DATA_DIR, { files: documents(DATA_DOCUMENTS) }],
  [RECONSTRUCTION_DIR, { files: /^reconstruction\.json(\..+\.bin)?$/ }],
  [INTERNAL_DIR, { files: documents(['dialogs.json']) }],
  ['images', { photos: true, files: /^index\.csv$/ }],
  ['images-derived', { photos: true, computed: true }],
  ['masks', { photos: true }],
  ['keypoints', { photos: true, computed: true }],
  ['keypoint_colors', { photos: true, computed: true }],
  ['descriptors', { photos: true, computed: true }],
  ['depthmaps', { photos: true, computed: true, files: /^index\.json$/ }],
  ['matches', { files: /^matches\.json(\..+\.bin)?$/ }],
  // dem_data.bin and dem_mask.bin: the pixels of a DEM saved before documents named their
  // binary files, which are still read (utils/opfs/products.js).
  ['products', { files: /^((dem|ortho)(-[\w-]+)?\.json(\..+\.bin)?|dem_(data|mask)\.bin)$/ }],
  ['lod', { files: /^[\w-]+\.(lod|hier|copc\.laz)$/ }],
  ['external', { files: /^(index\.json|[\w-]+\.(bin|cog|src))$/ }],
  [RUNS_DIR, {}],
])
// The files at the top; format versions before 3 kept their documents and the
// reconstruction's binary files there.
const TOP_FILES = new Set(['project.json', 'preview.jpg', LOG_NAME, 'log.json', ...Object.keys(MOVED_DOCUMENTS)])
const OLD_BINARY_FILE = /^(reconstruction\.json|recon)\.[^/]+\.bin$/

const isTopFile = (name) => TOP_FILES.has(name) || OLD_BINARY_FILE.test(name)

/** Whether `name`, at the top of a project's folder, is the project's. */
export const isProjectEntry = (name) => PROJECT_FOLDERS.has(name) || isTopFile(name)

/**
 * Whether the file at `relPath` is project data. `photoIds` (a Set of uuids): the photos
 * the project lists; without it, a photo's file is judged by its folder alone.
 */
export function isProjectFile(relPath, photoIds = null) {
  const [folder, name, more] = String(relPath).split('/')
  if (name === undefined) return isTopFile(folder)
  const rule = PROJECT_FOLDERS.get(folder)
  if (!rule || more !== undefined) return false
  return !!rule.files?.test(name) || (!!rule.photos && (!photoIds || photoIds.has(name.split('.')[0])))
}

/**
 * Whether `relPath`, a file of a project about to be written, is one computed for a photo.
 * A file that has its name already is a leftover: removing a photo can leave some behind.
 */
export const isComputedFile = (relPath) => !!PROJECT_FOLDERS.get(String(relPath).split('/')[0])?.computed

// The list of photos a project still has to get from its dataset, and those that arrived:
// named by their place in the list, or by the ID of the photo.
const PENDING_PHOTO = new RegExp(
  `^${INTERNAL_DIR}/${RUNS_DIR}/${DATASET_PHOTOS_DIR}/(pending\\.json|\\d+(\\.\\w+)?|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$`,
)

/**
 * Whether the file at `relPath` was written by WebSfM for the project whose photos are
 * `photoIds`: its data, and what it keeps for this browser only (the console log, run
 * journals, photos still to import, earlier versions, migration copies). What replaces a project in a folder on
 * the user's disk removes and overwrites these files and no other.
 */
export function isOwnFile(relPath, photoIds) {
  const path = String(relPath)
  const local = /^(?:internal\/)?(?:runs\/[a-z][a-z0-9-]*\.json|format-migration\.json)$/
  if (isProjectFile(path, photoIds) || isLogPath(path) || path === DATASET_DOCUMENT_PATH || local.test(path))
    return true
  if (PENDING_PHOTO.test(path)) return true
  if (path.startsWith('internal/history/')) return !!parseVersionName(path.slice('internal/history/'.length))
  const copied = /^(?:internal\/backups\/)?(.+)\.v\d+\.bak$/.exec(path)
  return !!copied && isProjectFile(copied[1], photoIds)
}

// Recomputable but expensive — the "exclude cached/derived data" option drops
// these three and nothing else. Safe to drop because every one of them heals:
// derived image blobs re-transcode on a cache miss, depth maps are simply absent
// (the store treats absence as "not computed yet"), products regenerate.
export const ARCHIVE_DERIVED_DIRS = ['images-derived', 'depthmaps', 'products']

// Should this project-relative path go into the archive?
export function shouldArchivePath(relPath, { includeDerived = true } = {}) {
  const path = String(relPath || '')
  if (!path) return false
  const top = path.split('/')[0]
  if (ARCHIVE_EXCLUDE.includes(path) || isLogPath(path)) return false
  if (MIGRATION_LEFTOVER.test(path)) return false
  // It says which project and dataset a project file belongs to: each save into a
  // dataset writes its own, and a copy is another project.
  if (path === DATASET_DOCUMENT_PATH) return false
  // A run journal (core/runJournal.js) belongs to the tab that ran it.
  if (top === 'runs' || path.startsWith('internal/runs/')) return false
  if (top === INCOMING_DIR) return false
  // Earlier versions of the documents (core/documentHistory.js) stay in this browser:
  // a project file or a copy carries the project as it is now.
  if (path.startsWith('internal/history/')) return false
  if (!includeDerived && ARCHIVE_DERIVED_DIRS.includes(top)) return false
  return true
}

// Should this path go into a project file kept in a dataset? As for any project file,
// but only what is known to be the project's (isProjectFile), what is made again from the photos is left out, depth maps unless asked for, and
// the photos in `referenced` (paths), which the dataset already holds.
export function shouldSaveToDataset(relPath, { includeDepthmaps = false, referenced = new Set() } = {}) {
  if (!shouldArchivePath(relPath) || !isProjectFile(relPath)) return false
  const top = String(relPath).split('/')[0]
  if (top === 'images-derived' || (top === 'depthmaps' && !includeDepthmaps)) return false
  return !referenced.has(relPath)
}

// Compression method per entry: 8 = deflate, 0 = store.
// JSON is the only thing worth compressing — everything else in a project is
// either already-compressed (JPEG/PNG blobs, the original images) or float
// binary, where deflate costs real CPU for a few percent.
export function archiveCompression(relPath) {
  return /\.json$/i.test(String(relPath || '')) ? 8 : 0
}

/**
 * @param {{ project?: *, appVersion?: string | null, includeDerived?: boolean, now?: Date }} [opts]
 */
export function buildManifest({ project, appVersion = null, includeDerived = true, now = new Date() } = {}) {
  const p = project || {}
  return {
    format: PROJECT_ARCHIVE_FORMAT,
    version: PROJECT_ARCHIVE_VERSION,
    exportedAt: now.toISOString(),
    appVersion,
    includesDerived: !!includeDerived,
    project: {
      name: p.name ?? 'Project',
      sceneType: p.sceneType ?? 'aerial',
      crs: p.crs ?? null,
      createdAt: p.createdAt ?? null,
    },
  }
}

// → { ok, manifest } or { ok: false, code, error }. The error strings are user-facing.
export function validateManifest(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'not-project', error: 'not a WebSfM project file (no manifest)' }
  }
  if (raw.format !== PROJECT_ARCHIVE_FORMAT) {
    return { ok: false, code: 'not-project', error: `not a WebSfM project file (format "${raw.format ?? '—'}")` }
  }
  const version = Number(raw.version)
  if (!Number.isFinite(version) || version < 1) {
    return { ok: false, code: 'invalid', error: `project file has an invalid version (${raw.version})` }
  }
  if (version > PROJECT_ARCHIVE_VERSION) {
    return {
      ok: false,
      code: 'newer-format',
      error:
        `project file was written by a newer version of WebSfM ` +
        `(format v${version}, this app reads up to v${PROJECT_ARCHIVE_VERSION})`,
    }
  }
  return { ok: true, manifest: raw }
}

// A ZIP local-file-header signature. Cheap magic-byte gate before any decode —
// the same discipline as the PLY/LAS sniff (never text-decode a big binary).
export function looksLikeZipHead(head) {
  const u8 = head instanceof Uint8Array ? head : new Uint8Array(head || [])
  return u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07)
}

export function isProjectArchiveName(fileName = '') {
  return new RegExp(`\\${PROJECT_ARCHIVE_EXT}$`, 'i').test(String(fileName))
}

// A safe, readable download name. Keeps the project name recognisable but
// strips anything a filesystem would object to.
export function archiveFileName(projectName) {
  const base = String(projectName || 'project')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .slice(0, 80)
  return `${base || 'project'}${PROJECT_ARCHIVE_EXT}`
}

// Importing never overwrites: a name collision gets a suffix rather than a
// prompt (the project is new and freely renameable afterwards).
export function importedProjectName(name, existingNames = []) {
  const taken = new Set(existingNames)
  const base = String(name || 'Imported project')
  if (!taken.has(base)) return base
  return suffixedName(base, 'imported', taken)
}

// A duplicate's name: always marked, "Survey (copy)", then "Survey (copy 2)" …
export function duplicateProjectName(name, existingNames = []) {
  return suffixedName(String(name || 'Project'), 'copy', new Set(existingNames))
}

function suffixedName(base, word, taken) {
  let candidate = `${base} (${word})`
  let n = 2
  while (taken.has(candidate)) candidate = `${base} (${word} ${n++})`
  return candidate
}

// Pre-flight for a project file → { ok, error }. The archive is ZIP64 past 4 GiB
// (utils/zip.js), so the only bound is JavaScript's exact integer range for offsets.
export function archiveSizeVerdict(totalBytes) {
  if (!(totalBytes < Number.MAX_SAFE_INTEGER)) {
    return { ok: false, error: `project is ${formatBytes(totalBytes)}, too large for a project file` }
  }
  return { ok: true }
}

// Reject zip entry names that would escape the project directory or collide
// with the manifest. Entry names come from an untrusted file.
export function isSafeArchiveEntry(name) {
  const n = String(name || '')
  if (!n || n.endsWith('/')) return false // directory marker
  if (n.startsWith('/') || /^[a-zA-Z]:/.test(n)) return false
  if (n.includes('\\')) return false
  return !n.split('/').some((p) => p === '' || p === '.' || p === '..')
}

// Per-top-level-section byte counts, for the export log line (heavy-logging
// convention: every derived number the user might question gets printed).
export function summarizeSections(entries) {
  const bySection = new Map()
  for (const { relPath, size } of entries) {
    const parts = String(relPath).split('/')
    const section = parts.length > 1 ? parts[0] : 'project'
    bySection.set(section, (bySection.get(section) || 0) + (size || 0))
  }
  return [...bySection.entries()].sort((a, b) => b[1] - a[1]).map(([section, bytes]) => ({ section, bytes }))
}

// The one byte formatter (core/formatBytes.js), re-exported for existing importers.
export { formatBytes }
