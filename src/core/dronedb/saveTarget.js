// Where "Save to DroneDB" puts a project file, and what it may tell the user before the
// upload. Pure.
import { uniqueImageLabel } from '../io/imageDuplicates.js'
import { archiveFileName, PROJECT_ARCHIVE_EXT } from '../io/projectArchive.js'
import { baseName, isSafeFolder, isSafeSegment, parentFolder } from './paths.js'

/** The folder of the dataset that holds what comes from processing on this computer. */
const DEFAULT_PARENT_FOLDER = 'local_processing'
export const GCP_LIST_NAME = 'gcp_list.txt'

export const joinPath = (folder, name) => (folder ? `${folder}/${name}` : name)

// A project's name as one name of a dataset path.
function safeName(projectName) {
  const file = archiveFileName(String(projectName ?? '').replace(/\p{Cc}/gu, ''))
  const name = file.slice(0, -PROJECT_ARCHIVE_EXT.length).trim()
  return isSafeSegment(name) ? name : 'project'
}

/** The folder a project is saved and published into unless the user names another. */
export const defaultFolder = (projectName) => joinPath(DEFAULT_PARENT_FOLDER, safeName(projectName))

/** Where a project goes: where its file is, or a folder and a file named after it. */
export function defaultSaveTarget(projectName, link) {
  if (link?.path) return { folder: parentFolder(link.path), name: baseName(link.path) }
  return { folder: defaultFolder(projectName), name: `${safeName(projectName)}${PROJECT_ARCHIVE_EXT}` }
}

/**
 * What the user typed as folder and file name → { folder, name, path }, with the project
 * file extension added, or null when it is not a place in a dataset.
 */
export function savePath(folder, name) {
  const dir = String(folder ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
  let file = String(name ?? '').trim()
  if (!file || file.toLowerCase() === PROJECT_ARCHIVE_EXT) return null
  if (!file.toLowerCase().endsWith(PROJECT_ARCHIVE_EXT)) file += PROJECT_ARCHIVE_EXT
  if (!isSafeFolder(dir) || !isSafeSegment(file)) return null
  return { folder: dir, name: file, path: joinPath(dir, file) }
}

/** `name`, or "name (2)" and so on, that none of `taken` is, whatever the letter case. */
export function freeName(name, taken) {
  const used = new Set([...taken].map((n) => n.toLowerCase()))
  return uniqueImageLabel(name, { has: (n) => used.has(n.toLowerCase()) })
}

/**
 * What to say about the storage before an upload of `bytes`.
 * @param {{ known: boolean, free?: number|null }|null} quota createDatasetClient().freeQuota
 * @returns {'unknown'|'unlimited'|'enough'|'short'}
 */
export function quotaVerdict(quota, bytes) {
  if (!quota?.known) return 'unknown'
  if (quota.free === null || quota.free === undefined) return 'unlimited'
  return quota.free < bytes ? 'short' : 'enough'
}

/** Whether a project has GCP marks that a `gcp_list.txt` could hold. */
export const hasGcpMarks = (gcps) =>
  (gcps ?? []).some(
    (g) => g.pendingMarks?.length || g.observations?.some((o) => Number.isFinite(o.px) && Number.isFinite(o.py)),
  )
