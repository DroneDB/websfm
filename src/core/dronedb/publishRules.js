// Where publishing writes in a dataset, and what a file that is already there means.
// Pure.

import { MESH_FOLDER, MESH_SIDECAR } from '../products/publishPlan.js'
import { isSafeDatasetPath } from './paths.js'

export const PUBLISH_ROOT = 'local_processing'
export const GCP_LIST_FILE = 'gcp_list.txt'

/** The folder a project is published into unless the user names another. */
export function defaultPublishFolder(projectName) {
  const name = String(projectName ?? '')
    .replace(/[\\/\p{Cc}]+/gu, '_')
    .trim()
    .replace(/^\.+$/, '')
  return `${PUBLISH_ROOT}/${name || 'project'}`
}

/** What the user typed as a folder, without the slashes and blanks around it. */
export const cleanFolder = (text) => text.trim().replace(/^\/+|\/+$/g, '')

export const isPublishFolder = (folder) => isSafeDatasetPath(folder)

const inMeshFolder = (file) => file.startsWith(`${MESH_FOLDER}/`)

/**
 * The files (relative to the folder published into) to look up before a product is sent.
 * A mesh without a sidecar still looks for one: an older mesh's would place the new one.
 */
export function probedFiles(files) {
  return files.some(inMeshFolder) && !files.includes(MESH_SIDECAR) ? [...files, MESH_SIDECAR] : files
}

/** Whether replacing the files would leave an older sidecar beside a mesh that has none. */
export const replacingLeavesSidecar = (files, existing) =>
  existing.includes(MESH_SIDECAR) && !files.includes(MESH_SIDECAR)

/**
 * The name of a file under the n-th new name (n from 2; 0 is its own name). A mesh keeps
 * its file names, which refer to each other, and the name of its folder, by which the
 * server knows it as a result: it goes under a new parent folder.
 */
export function variantFile(file, n) {
  if (!n) return file
  if (inMeshFolder(file)) return `mesh_${n}/${file}`
  const dot = file.lastIndexOf('.')
  return dot > 0 ? `${file.slice(0, dot)}_${n}${file.slice(dot)}` : `${file}_${n}`
}

export const datasetPath = (folder, file) => `${folder}/${file}`
