// `data/dronedb.json`, the one document a project file kept in a DroneDB dataset adds:
// where the file belongs, which photos are references to dataset entries instead of
// entries of the file, and a summary that is enough to judge, before the download,
// whether this computer can hold and process the project. Pure; the file I/O is in
// utils/projectFile.js.
import { imageFileSize } from '../io/imageDuplicates.js'
import { DATASET_DOCUMENT_PATH, isSafeArchiveEntry } from '../io/projectArchive.js'
import { AUTO_DETAIL } from '../dense/depthDetail.js'
import { DEPTHMAP_DEFAULTS, DEPTHMAP_QUALITY_META } from '../defaults.user.js'
import { DETAIL_SCALE, askedDepthScale, depthMapScale, mapPixels, nearestDetail } from './capacityGate.js'
import { HUB_BUILD_NUMBER } from './hubBuild.js'

export { DATASET_DOCUMENT_PATH }
export const DATASET_SCHEMA = 1
// The details a project can be at: never the automatic one.
const DETAIL_LEVELS = DEPTHMAP_QUALITY_META.map((q) => q.id).filter((id) => id !== AUTO_DETAIL)

// Whether a run with these settings of the dialog had a detail or a size of its own.
const namesDetail = (settings) =>
  !!settings && ((settings.quality ?? DEPTHMAP_DEFAULTS.quality) !== AUTO_DETAIL || settings.maxDim > 0)

/** A project or photo ID that is safe as the name of a file or folder. */
export const isSafeId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id)

/** A dataset path: relative, '/'-joined, no way out of its folder, no control characters. */
export const isSafeDatasetPath = (path) =>
  typeof path === 'string' &&
  ![...path].some((c) => c.charCodeAt(0) < 32) &&
  // The rule every entry of a project file passes (backslashes, drive letters, "..").
  isSafeArchiveEntry(path)

/**
 * The photos that a project file leaves out, as references: those that came from a
 * dataset entry and still are what that entry holds.
 *
 * @param {object[]} records photo records of project.json
 * @param {{ datasetHashes?: Map<string, string>|null, hasOriginal?: (uuid: string) => boolean }} [opts]
 *   `datasetHashes` (path → current entry hash): a photo whose entry changed or is gone
 *   goes into the file instead, unless this browser has no original of it either.
 * @returns {{ uuid: string, path: string, hash: string }[]}
 */
export function referencePhotos(records, { datasetHashes = null, hasOriginal = () => true } = {}) {
  return (records ?? [])
    .filter((r) => r.datasetPath && r.hash)
    .filter((r) => !datasetHashes || datasetHashes.get(r.datasetPath) === r.hash || !hasOriginal(r.uuid))
    .map((r) => ({ uuid: r.uuid, path: r.datasetPath, hash: r.hash }))
}

// The sizes of the photos that get depth maps: those the alignment `placed` (their uuids),
// all of them without an alignment.
function mappedSizes(records, placed) {
  const known = new Set(placed)
  return (records ?? [])
    .filter((r) => !known.size || known.has(r.uuid))
    .map((r) => ({ uuid: r.uuid, width: r.meta?.width, height: r.meta?.height }))
}

/**
 * The detail a project is worked on at: that of its depth maps, else of its last Depth
 * Maps run or, for a project that has neither or whose run left the detail to WebSfM, null.
 *
 * @param {object[]} records photo records of project.json
 * @param {{ maps?: object[]|null, settings?: object|null }} made `maps` the entries of the
 *   index of the depth maps; `settings` `{ quality }` of the detail that the project keeps,
 *   else the last run's settings of the Depth Maps dialog,
 *   which keeps only what differs from the defaults
 * @param {string[]|null} [placed] as in photoSummary
 * @returns {string|null} depth-map quality ('low' … 'ultra')
 */
export function projectDetail(records, { maps, settings }, placed = null) {
  const photos = mappedSizes(records, placed)
  const scale =
    depthMapScale(maps ?? [], photos) ??
    (namesDetail(settings) ? askedDepthScale({ ...DEPTHMAP_DEFAULTS, ...settings }, photos) : null)
  return scale ? nearestDetail(scale) : null
}

// Rounded to a thousandth.
const toMegapixels = (pixels) => Math.round(pixels / 1000) / 1000

/**
 * @param {object[]} records photo records of project.json
 * @param {string|null} [detail] depth-map quality ('low' … 'ultra')
 * @param {string[]|null} [placed] the uuids of the photos the alignment placed, which are the
 *   ones that get depth maps; none, or null without an alignment: all photos
 * @returns {{ photos: number, megapixels: number, workingMegapixels?: number, detail: string|null, photoBytes: number }}
 *   `workingMegapixels`: the pixels of the depth maps at `detail`; absent when no size is known
 */
export function photoSummary(records, detail = null, placed = null) {
  let pixels = 0
  let photoBytes = 0
  for (const r of records ?? []) {
    pixels += (r.meta?.width || 0) * (r.meta?.height || 0)
    photoBytes += imageFileSize(r) ?? 0
  }
  const working = mapPixels(mappedSizes(records, placed), DETAIL_SCALE[detail] ?? DETAIL_SCALE.medium)
  return {
    photos: records?.length ?? 0,
    megapixels: toMegapixels(pixels),
    detail: DETAIL_LEVELS.includes(detail) ? detail : null,
    photoBytes,
    ...(working != null ? { workingMegapixels: toMegapixels(working) } : {}),
  }
}

export function buildDatasetDocument({ projectId, org, ds, path, summary, references }) {
  return { schema: DATASET_SCHEMA, hubBuild: HUB_BUILD_NUMBER, projectId, org, ds, path, summary, references }
}

const isCount = (v) => Number.isFinite(v) && v >= 0
const isText = (v) => typeof v === 'string' && v !== ''

/**
 * Check a parsed data/dronedb.json, which comes from a file anyone may have changed.
 * → { ok: true, document } or { ok: false, code: 'newer-build' | 'invalid', error }.
 */
export function readDatasetDocument(raw) {
  const invalid = (what) => ({ ok: false, code: 'invalid', error: `project file has an invalid ${what}` })
  if (!raw || typeof raw !== 'object') return invalid(DATASET_DOCUMENT_PATH)
  const { schema, hubBuild, projectId, org, ds, path, summary, references } = raw
  if (!Number.isInteger(schema) || schema < 1) return invalid('schema version')
  if (!Number.isInteger(hubBuild) || hubBuild < 1) return invalid('build number')
  if (hubBuild > HUB_BUILD_NUMBER || schema > DATASET_SCHEMA) {
    return {
      ok: false,
      code: 'newer-build',
      error: `project file was written by a newer version (build ${hubBuild}, this is build ${HUB_BUILD_NUMBER})`,
    }
  }
  if (!isSafeId(projectId)) return invalid('project ID')
  if (!isText(org) || !isText(ds)) return invalid('dataset')
  if (!isSafeDatasetPath(path)) return invalid('path')
  if (!summary || !['photos', 'megapixels', 'photoBytes'].every((k) => isCount(summary[k]))) return invalid('summary')
  if (summary.detail != null && !DETAIL_LEVELS.includes(summary.detail)) return invalid('summary')
  if (!Array.isArray(references)) return invalid('list of references')
  if (summary.workingMegapixels != null && !isCount(summary.workingMegapixels)) return invalid('summary')
  const seen = new Set()
  for (const r of references) {
    if (!isSafeId(r?.uuid) || seen.has(r.uuid)) return invalid('reference ID')
    if (!isSafeDatasetPath(r.path)) return invalid(`reference path (${JSON.stringify(r.path)})`)
    if (!isText(r.hash)) return invalid('reference hash')
    seen.add(r.uuid)
  }
  return {
    ok: true,
    document: {
      schema,
      hubBuild,
      projectId,
      org,
      ds,
      path,
      summary: {
        photos: summary.photos,
        megapixels: summary.megapixels,
        ...(summary.workingMegapixels != null ? { workingMegapixels: summary.workingMegapixels } : {}),
        detail: summary.detail ?? null,
        photoBytes: summary.photoBytes,
      },
      references: references.map((r) => ({ uuid: r.uuid, path: r.path, hash: r.hash })),
    },
  }
}
