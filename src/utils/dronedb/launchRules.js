// The rules of a project that comes from a dataset: how its photos are added, how it is
// named, whether it has work the dataset lacks and which photos a pixel step misses.
// Pure: plain values in, plain values out.
import { PROJECT_STATES, projectState } from '../../core/dronedb/projectState.js'

/** One import of thousands of photos stops the tab; groups of this size do not. */
export const IMPORT_GROUP = Object.freeze({ photos: 1000, bytes: 4e9 })

/** The photos in order, cut into groups; a photo larger than a group is alone in one. */
export function importGroups(photos, { photos: most = IMPORT_GROUP.photos, bytes = IMPORT_GROUP.bytes } = {}) {
  const groups = []
  let group = []
  let size = 0
  for (const photo of photos) {
    if (group.length && (group.length >= most || size + photo.size > bytes)) {
      groups.push(group)
      group = []
      size = 0
    }
    group.push(photo)
    size += photo.size
  }
  if (group.length) groups.push(group)
  return groups
}

/** `name`, or "name (2)" … when a project of the list has it. */
export function freeProjectName(name, taken) {
  const used = new Set(taken)
  let candidate = name
  for (let n = 2; used.has(candidate); n++) candidate = `${name} (${n})`
  return candidate
}

/**
 * Whether a project of a dataset holds work that is not in the dataset. `baseRevision`
 * is the project as its photos left it: a project that was never saved and is still so
 * has nothing to lose, and neither has one of a launch whose first photos are still to
 * come. Any other project that was never saved (a copy of one) holds its own work.
 * @param {{ dataset?: object, revision?: string }|null|undefined} entry
 */
export function hasUnsavedChanges(entry) {
  const link = entry?.dataset
  if (!link) return false
  const state = projectState(link, entry.revision)
  if (state !== PROJECT_STATES.NOT_SAVED) return state !== PROJECT_STATES.SAVED
  return link.baseRevision ? entry.revision !== link.baseRevision : !link.launchId
}

/**
 * The enabled photos of the model whose original is not here (all enabled ones while
 * there is no model).
 */
export function photosWithoutPixels(images, cameras = null) {
  return images.filter((img) => img.sourceMissing && img.enabled !== false && (!cameras?.size || cameras.has(img.uuid)))
}
