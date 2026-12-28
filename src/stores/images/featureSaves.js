// The features of photos on their way to disk: first the files, under a name that nothing
// uses yet (core/features/featureFiles.js), then the project document that names them, then
// the earlier files go. Until then the document says what is on disk, the photo's features of
// before, whatever else is saved meanwhile.
import * as opfs from '../../utils/opfs.js'
import { discardPersistenceFailure, trackPersistence } from '../../utils/persistence.js'
import { featureStem } from '../../core/features/featureFiles.js'

export function createFeatureSaves({ projects, save }) {
  // photo → { record: its features on disk, or null once those of `stem` are }
  const pending = new Map()
  const saveKey = (projectId, uuid) => `features:${uuid}:${projectId}`

  /** The features that the project document names for a photo. */
  const savedFeatures = (img) => pending.get(img.uuid)?.record ?? img

  /**
   * Save the new features of `img`, whose record has them already; `before`: what
   * featureRecord said of it until then. A failed save is done again as a whole (Retry).
   * `onSaved` is called once they are the photo's features on disk, by a Retry too. A later
   * save of the same photo takes its place. → when the first try has ended (rejects)
   */
  function saveFeatures(img, before, { keypoints, descriptors, onSaved }) {
    const projectId = projects.currentProjectId
    const { uuid } = img
    const stem = featureStem(img)
    const mine = { record: { uuid, ...(pending.get(uuid)?.record ?? before) }, stem }
    const old = featureStem(mine.record)
    pending.set(uuid, mine)
    const isLatest = () =>
      pending.get(uuid) === mine && projects.currentProjectId === projectId && projects.isPersisting
    return trackPersistence(saveKey(projectId, uuid), async () => {
      if (!isLatest()) return
      await Promise.all([
        opfs.saveKeypoints(projectId, stem, keypoints),
        opfs.saveColors(projectId, stem, keypoints),
        descriptors ? opfs.saveDescriptors(projectId, stem, descriptors) : null,
      ])
      if (!isLatest()) return void (await opfs.deleteFeatures(projectId, stem).catch(() => {}))
      mine.record = null
      await save(projectId)
      if (!isLatest()) return
      pending.delete(uuid)
      if (old !== stem) await opfs.deleteFeatures(projectId, old).catch(() => {})
      onSaved?.()
    })
  }

  /** The photo has no features any more (its record says so, or it is gone): the document is
   *  saved without them, then their files go, with those that `others` removes. */
  function dropFeatures(uuid, before, others = () => []) {
    const projectId = projects.currentProjectId
    const stems = [before, pending.get(uuid)?.record].filter(Boolean).map((r) => featureStem({ ...r, uuid }))
    pending.delete(uuid)
    discardPersistenceFailure(saveKey(projectId, uuid))
    return trackPersistence(`dropFeatures:${uuid}:${projectId}`, async () => {
      await save(projectId)
      await Promise.all([...[...new Set(stems)].map((stem) => opfs.deleteFeatures(projectId, stem)), ...others()])
    })
  }

  /** Files that no record names, of detections that a closed tab did not end. */
  function pruneFeatures(projectId, images) {
    const byUuid = new Map(images.map((img) => [img.uuid, img]))
    return opfs.pruneFeatures(projectId, (stem, uuid) => {
      const img = byUuid.get(uuid)
      return !img || stem === featureStem(img) || stem === featureStem({ ...savedFeatures(img), uuid })
    })
  }

  return { savedFeatures, saveFeatures, dropFeatures, pruneFeatures, reset: () => pending.clear() }
}
