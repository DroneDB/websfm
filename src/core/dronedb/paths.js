// What a dataset path, or one name in it, may be before it goes into a URL or a form. The
// values come from storage and from files, so none is trusted to stay inside its dataset.

const MAX_PATH_LENGTH = 4096
const CONTROL_CHARACTER = /\p{Cc}/u

/** One name: an organization, a dataset, or a segment of a path. */
export function isSafeSegment(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !CONTROL_CHARACTER.test(name)
  )
}

/** A dataset-relative path of a file or folder: no leading or trailing slash, no climbing. */
export function isSafeDatasetPath(path) {
  return typeof path === 'string' && path.length <= MAX_PATH_LENGTH && path.split('/').every(isSafeSegment)
}

/** A folder of a dataset, where '' is the root. */
export function isSafeFolder(path) {
  return path === '' || isSafeDatasetPath(path)
}

export const baseName = (path) => path.slice(path.lastIndexOf('/') + 1)
export const parentFolder = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
