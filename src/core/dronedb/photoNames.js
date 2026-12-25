// Names of photos in a project when they come from folders of a dataset: two photos
// with the same file name need different names in a project, because tables, masks,
// GCP marks and exports refer to a photo by its name. Pure.
import { basename } from '../io/nameMatch.js'
import { uniqueImageLabel } from '../io/imageDuplicates.js'

/**
 * A project name for each dataset path. A file name that only one path has stays as it
 * is; photos that share one get their path, with "_" between the folders
 * ("flight-1/DJI_0001.JPG" → "flight-1_DJI_0001.JPG"), and a " (2)" when that is taken
 * too. Names that differ in letter case only count as the same. The result does not
 * depend on the order of `paths`.
 *
 * @param {string[]} paths '/'-joined dataset paths
 * @param {{ taken?: Iterable<string> }} [opts] names already used in the project
 * @returns {Map<string, string>} path → name
 */
export function uniquePhotoNames(paths, { taken = [] } = {}) {
  const sorted = [...new Set(paths)].sort()
  const used = new CaseInsensitiveSet()
  for (const name of taken) used.add(name)
  const count = new Map()
  for (const path of sorted) {
    const key = basename(path).toLowerCase()
    count.set(key, (count.get(key) ?? 0) + 1)
  }
  const names = new Map()
  const alone = (path) => count.get(basename(path).toLowerCase()) === 1 && !used.has(basename(path))
  // Own file names first: a name built from a path must give way to a real file name.
  for (const path of sorted.filter(alone)) {
    names.set(path, basename(path))
    used.add(basename(path))
  }
  for (const path of sorted) {
    if (names.has(path)) continue
    const name = uniqueImageLabel(path.split('/').join('_'), used)
    names.set(path, name)
    used.add(name)
  }
  return names
}

class CaseInsensitiveSet {
  #set = new Set()
  add(name) {
    this.#set.add(name.toLowerCase())
  }
  has(name) {
    return this.#set.has(name.toLowerCase())
  }
}
