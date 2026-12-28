// The features of photos on their way to disk: first the files, under a name that nothing
// uses yet (core/features/featureFiles.js), then the project document that names them, then
// the earlier files go. Until then the document says what is on disk, the photo's features of
// before, whatever else is saved meanwhile.
import * as opfs from '../../utils/opfs.js'
import { discardPersistenceFailure, trackPersistence } from '../../utils/persistence.js'
import { featureStem } from '../../core/features/featureFiles.js'

export function createFeatureSaves({ projects, save, photoOf }) {
  // photo → { record: its features on disk, or null once those of the save are; onSettled }
  const pending = new Map()
  const saveKey = (projectId, uuid) => `features:${uuid}:${projectId}`
  const dropKey = (projectId, uuid) => `dropFeatures:${uuid}:${projectId}`
  const descriptorsKey = (projectId, uuid) => `descriptors:${uuid}:${projectId}`
  // The photo gets other features, or none: what failed to save of these is not saved again.
  function settle(projectId, uuid) {
    const { onSettled } = pending.get(uuid) ?? {}
    pending.delete(uuid)
    discardPersistenceFailure(saveKey(projectId, uuid))
    discardPersistenceFailure(descriptorsKey(projectId, uuid))
    onSettled?.()
  }

  /** The features that the project document names for a photo. */
  const savedFeatures = (img) => pending.get(img.uuid)?.record ?? img

  /**
   * Save the new features of `img`, whose record has them already; `before`: what
   * featureRecord said of it until then. A failed save is done again as a whole (Retry).
   * `onSaved` is called once they are the photo's features on disk, by a Retry too, and
   * `onSettled` then or when they are not needed any more: a later save of the same photo
   * takes their place, or the photo loses them. → when the first try has ended (rejects)
   */
  function saveFeatures(img, before, { keypoints, descriptors, onSaved, onSettled }) {
    const projectId = projects.currentProjectId
    const { uuid } = img
    const stem = featureStem(img)
    const mine = { record: { uuid, ...(pending.get(uuid)?.record ?? before) }, onSettled }
    const old = featureStem(mine.record)
    settle(projectId, uuid)
    pending.set(uuid, mine)
    const isLatest = () =>
      pending.get(uuid) === mine && projects.currentProjectId === projectId && projects.isPersisting
    return trackPersistence(saveKey(projectId, uuid), async (awaiting) => {
      if (!isLatest()) return
      await Promise.all([
        opfs.saveKeypoints(projectId, stem, keypoints),
        opfs.saveColors(projectId, stem, keypoints),
        descriptors ? opfs.saveDescriptors(projectId, stem, descriptors) : null,
      ])
      if (!isLatest()) return void (await opfs.deleteFeatures(projectId, stem).catch(() => {}))
      mine.record = null
      await awaiting(save(projectId))
      if (!isLatest()) return
      pending.delete(uuid)
      if (old !== stem) await opfs.deleteFeatures(projectId, old).catch(() => {})
      onSaved?.()
      onSettled?.()
    })
  }

  /**
   * Save descriptors made again for the detection `stem` of a photo, whose other files are
   * there. Nothing is written once the photo has the features of another one.
   */
  function saveDescriptorsAgain(img, stem, descriptors) {
    const projectId = projects.currentProjectId
    return trackPersistence(descriptorsKey(projectId, img.uuid), async () => {
      if (featureStem(img) === stem) await opfs.saveDescriptors(projectId, stem, descriptors)
    })
  }

  /** The photo has no features any more (its record says so, or it is gone): the document is
   *  saved without them, then their files go, with those that `others` removes. On a storage
   *  that has no room for the document they make the room: `others(true)` is then asked for
   *  what can be made again, as the photo's features can, and the rest goes after it.
   *  A photo that is in the project again when this runs (imported anew, before a Retry) keeps
   *  what it has now. */
  function dropFeatures(uuid, before, others = () => []) {
    const projectId = projects.currentProjectId
    const stems = [before, pending.get(uuid)?.record].filter(Boolean).map((r) => featureStem({ ...r, uuid }))
    settle(projectId, uuid)
    const gone = !photoOf(uuid)
    return trackPersistence(dropKey(projectId, uuid), async (awaiting) => {
      const features = () =>
        [...new Set(stems)]
          .filter((stem) => !isOf(photoOf(uuid), stem))
          .map((stem) => opfs.deleteFeatures(projectId, stem))
      const rest = (again) => (gone && photoOf(uuid) ? [] : others(again))
      try {
        await awaiting(save(projectId))
      } catch (error) {
        if (!opfs.isStorageFull(error)) throw error
        await Promise.all([...features(), ...rest(true)])
        await awaiting(save(projectId))
      }
      await Promise.all([...features(), ...rest(false)])
    })
  }

  /** A photo comes (back) into the project: what a removal could not delete of it is its own now. */
  const keepFiles = (uuid) => discardPersistenceFailure(dropKey(projects.currentProjectId, uuid))

  // Whether the feature files `stem` are the photo's, on disk or on their way there.
  const isOf = (img, stem) =>
    !!img && (stem === featureStem(img) || stem === featureStem({ ...savedFeatures(img), uuid: img.uuid }))

  /** Files that no record names, of detections and removals that a closed tab did not end.
   *  `images()`: the photos of the open project, as they are when a file is looked at. */
  function pruneFeatures(projectId, images) {
    const opened = new Map(images().map((img) => [img.uuid, img]))
    return opfs.pruneFeatures(
      projectId,
      (stem, uuid) =>
        projects.currentProjectId !== projectId ||
        isOf(opened.get(uuid), stem) ||
        isOf(
          images().find((img) => img.uuid === uuid),
          stem,
        ),
    )
  }

  return {
    savedFeatures,
    saveFeatures,
    saveDescriptorsAgain,
    dropFeatures,
    keepFiles,
    pruneFeatures,
    reset: () => pending.clear(),
  }
}
