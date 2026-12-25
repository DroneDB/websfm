// Every address WebSfM asks of the Registry or links to in the Hub, built from the
// organization, the dataset and a path only, each name encoded on its own. A name that
// could leave its place (core/dronedb/paths.js) throws instead of building an address.

import { isSafeDatasetPath, isSafeFolder, isSafeSegment } from './paths.js'

function checked(value, isSafe, what) {
  if (!isSafe(value)) throw new Error(`Unsafe ${what}`)
  return value
}

const segment = (name, what) => encodeURIComponent(checked(name, isSafeSegment, what))
const encodedSegments = (path) => path.split('/').map(encodeURIComponent).join('/')

export const organizationUrl = (org) => `/orgs/${segment(org, 'organization')}`
const datasetApi = (org, ds) => `${organizationUrl(org)}/ds/${segment(ds, 'dataset')}`
export const userStorageUrl = () => '/users/storage'
export const refreshUrl = () => '/users/authenticate/refresh'

export const downloadUrl = (org, ds, path) =>
  `${datasetApi(org, ds)}/download/${encodedSegments(checked(path, isSafeDatasetPath, 'path'))}`
export const searchUrl = (org, ds) => `${datasetApi(org, ds)}/search`
export const uploadUrl = (org, ds) => `${datasetApi(org, ds)}/obj`
export const chunkUrl = (org, ds) => `${uploadUrl(org, ds)}/chunk`
export const chunkSessionUrl = (org, ds, fileId) => `${chunkUrl(org, ds)}/${segment(fileId, 'file id')}`
export const commitUrl = (org, ds, fileId) => `${chunkSessionUrl(org, ds, fileId)}/commit`

/** The Hub page that shows a folder of the dataset ('' for its root). */
export function hubFolderLink(org, ds, folder = '') {
  // The Hub's pages have no `ds` in their address, unlike the API.
  const root = `/r/${segment(org, 'organization')}/${segment(ds, 'dataset')}`
  checked(folder, isSafeFolder, 'folder')
  return folder ? `${root}/files/${encodedSegments(folder)}` : root
}
