// The intermediate files of a project: depth maps and descriptors. A later step makes
// them again, so they can be deleted to free space; everything else stays (photos,
// keypoints, matches, models, control points, masks, measurements, clouds and products,
// the depth previews of the photo view). Temporary files of a run are removed by the run
// itself. Pure: which files, which photos, and after which workflow.
import { siftNeedsTiles } from './features/detectPlan.js'
import { maskKeyOf } from './maskKey.js'

// The planes (also those a stopped pass staged beside them) and their index.
const DEPTH_FILE = /^depthmaps\/(?:index\.json|(.+)\.(?:depth|cost|nrm|rgb)\.bin)$/
const DESCRIPTOR_FILE = /^descriptors\/(.+)\.(?:u8|bin)$/

/**
 * Whether a photo has SIFT features that WebSfM itself detected, so it had descriptors:
 * without a file they were deleted. Imported features may never have had any.
 */
export function hadDescriptors(img) {
  const detected = img?.detectSettings
  return (
    img?.kpStatus === 'done' && img.kpCount > 0 && (img.detector ?? 'sift') === 'sift' && !!detected && !detected.source
  )
}

/** Whether such a photo can be detected again: its settings on record, its original at hand. */
export function canDetectAgain(img) {
  return (
    hadDescriptors(img) &&
    img.detectScale > 0 &&
    Math.max(img.meta?.width || 0, img.meta?.height || 0) > 0 &&
    !img.sourceMissing &&
    img.previewFailReason !== 'source-lost'
  )
}

/**
 * Whether its descriptors can be made again as they were (the detector gives the same
 * result each time), so they may be deleted: also the mask is the one they were detected
 * under. A record that does not say which that was cannot promise it, and keeps its own.
 */
export const canMakeDescriptorsAgain = (img) => canDetectAgain(img) && img.detectSettings.maskKey === maskKeyOf(img)

const given = (key, value) => (value == null ? {} : { [key]: value })

/**
 * The detector's options that give a photo's stored keypoints (and their descriptors)
 * again, from its record (stores/images/detection.js detectSettings). The working size
 * and the keypoint cap are the ones the run resolved to, so nothing is derived again.
 * The mask is the photo's own and is added by the caller.
 */
export function replayDetectSettings(img) {
  const d = img.detectSettings
  const settings = {
    detector: 'sift',
    maxDim: Math.round(img.detectScale * Math.max(img.meta.width, img.meta.height)),
    maxDimMode: 'absolute',
    ...given('maxKeypoints', d.maxKeypointsEffective ?? d.maxKeypoints),
    ...given('contrastThreshold', d.contrastThreshold),
    ...given('tiling', d.tiling),
    ...given('tileSize', d.tileSize),
    ...given('overlap', d.overlap),
    ...given('faintRetry', d.faintRetry),
    // Absent on records made before these were stored: what detection did then.
    maxOrientations: d.maxOrientations ?? 1,
    capRule: d.capRule ?? 'response',
    subpixel: !!d.subpixel,
    turn: d.turn || 0,
  }
  if (siftNeedsTiles(img.meta.width, img.meta.height, settings)) settings.tiling = 'auto'
  return settings
}

/**
 * Of `now`, the files that were in `asked` too and have not been written since (both
 * [{ relPath, bytes, modified }]): what a yes to a question about `asked` still covers.
 * The depth maps go as one set, and so do a photo's descriptor files: where one is new,
 * all stay.
 */
export function filesInBoth(asked, now) {
  const key = (f) => `${f.relPath}|${f.bytes}|${f.modified}`
  const set = ({ relPath }) => (DEPTH_FILE.test(relPath) ? 'depth maps' : DESCRIPTOR_FILE.exec(relPath)?.[1])
  const had = new Set(asked.map(key))
  const changed = new Set(now.filter((f) => !had.has(key(f))).map(set))
  return now.filter((f) => had.has(key(f)) && !changed.has(set(f)))
}

/**
 * What can be deleted of `files` ([{ relPath, bytes }], a project's folder).
 * `remakeable`: the stems (features/featureFiles.js) of the photos whose descriptors can be
 * made again.
 * → { bytes, depthBytes, depthMaps, descriptorBytes, descriptorPhotos: stems,
 *     keptDescriptorPhotos: how many keep theirs }
 */
export function intermediateFiles(files, remakeable) {
  let depthBytes = 0,
    descriptorBytes = 0
  const maps = new Set(),
    photos = new Set(),
    kept = new Set()
  for (const { relPath, bytes } of files) {
    const depth = DEPTH_FILE.exec(relPath)
    if (depth) {
      depthBytes += bytes
      // A staged plane is `<uuid>.<pass>.<plane>.bin`: the same map.
      if (depth[1]) maps.add(depth[1].split('.')[0])
      continue
    }
    const uuid = DESCRIPTOR_FILE.exec(relPath)?.[1]
    if (!uuid) continue
    if (!remakeable.has(uuid)) kept.add(uuid)
    else {
      photos.add(uuid)
      descriptorBytes += bytes
    }
  }
  return {
    bytes: depthBytes + descriptorBytes,
    depthBytes,
    depthMaps: maps.size,
    descriptorBytes,
    descriptorPhotos: [...photos],
    keptDescriptorPhotos: kept.size,
  }
}

// The workflow blocks that make a product from the depth maps.
const DEPTH_MAP_USERS = ['dense', 'gen-ortho']

/**
 * Whether a workflow run was a complete one, after which the intermediate files have
 * done their work: it completed, all of it (not a chosen selection of blocks), and a
 * later block of the same run read the depth maps it made or found. So a step started
 * alone never counts: the next one may need the maps. `run`: useWorkflowRunner's
 * lastOutcome.
 */
export function completesWorkflow(run) {
  if (run?.outcome !== 'completed' || run.selection) return false
  const blocks = run.blocks ?? []
  const lastDepth = blocks.findLastIndex((b) => b.type === 'compute-depth')
  // A reused product read nothing.
  const lastUse = blocks.findLastIndex((b) => DEPTH_MAP_USERS.includes(b.type) && b.status === 'completed')
  return lastDepth >= 0 && lastUse > lastDepth
}
