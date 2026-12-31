// The record the Hub leaves in localStorage for the tab it opens: which dataset, which
// photos or which project file, and the limits of this computer. It is checked field by
// field before anything uses it; only the known fields come out.

import { LAUNCH_FUTURE_TOLERANCE_MS, LAUNCH_MAX_AGE_MS } from './protocol.js'
import { isSafeDatasetPath, isSafeFolder, isSafeSegment } from './paths.js'
import { AUTO_DETAIL } from '../dense/depthDetail.js'

export const LAUNCH_RECORD_VERSION = 1

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DETAILS = ['low', 'medium', 'high', 'ultra']
const MESH_QUALITIES = ['low', 'medium', 'high']
const MAX_PHOTOS = 100_000

/** The localStorage key of a launch, or null when the id of the address is not one. */
export function launchStorageKey(id) {
  return typeof id === 'string' && UUID.test(id) ? `websfm.launch.${id}` : null
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isText = (v) => typeof v === 'string' && v !== '' && v.length <= 256 && !/\p{Cc}/u.test(v)
const isCount = (v) => Number.isSafeInteger(v) && v >= 0
const isAmount = (v) => Number.isFinite(v) && v > 0
// 0 is a limit of the pixels too: it permits no step that makes something of the photos.
const isLimit = (v) => Number.isFinite(v) && v >= 0
const isAbsent = (v) => v === undefined || v === null
const isSide = (v) => isAbsent(v) || (Number.isSafeInteger(v) && v > 0)

const invalid = (field) => ({ ok: false, reason: 'invalid', field })

function photoOf(p) {
  const ok = isObject(p) && isSafeDatasetPath(p.path) && isText(p.hash) && isCount(p.size)
  if (!ok || !isSide(p.width) || !isSide(p.height)) return null
  return { path: p.path, hash: p.hash, size: p.size, width: p.width ?? null, height: p.height ?? null }
}

function limitsOf(l, isProject) {
  if (!isObject(l) || !isAmount(l.memBudgetGb) || !isLimit(l.maxGigapixels)) return null
  // A project carries its own detail, so the record of one has none.
  if (isProject ? l.detail !== null : ![AUTO_DETAIL, ...DETAILS].includes(l.detail)) return null
  if (!MESH_QUALITIES.includes(l.meshQuality)) return null
  if (!isAbsent(l.maxDetail) && !DETAILS.includes(l.maxDetail)) return null
  const { memBudgetGb, maxGigapixels, detail, meshQuality, maxDetail = null } = l
  return { memBudgetGb, maxGigapixels, detail, meshQuality, maxDetail }
}

/**
 * @param {string | null | undefined} raw the stored text
 * @param {{ now?: () => number }} [clock]
 * @returns {{ ok: true, record: object } | { ok: false, reason: 'missing' | 'expired' | 'invalid' | 'version', field?: string }}
 */
export function parseLaunchRecord(raw, { now = Date.now } = {}) {
  if (isAbsent(raw)) return { ok: false, reason: 'missing' }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return invalid('record')
  }
  if (!isObject(data)) return invalid('record')
  // Before any other field: a newer record may shape them differently.
  if (data.version !== LAUNCH_RECORD_VERSION) {
    return Number.isInteger(data.version) ? { ok: false, reason: 'version' } : invalid('version')
  }

  const createdAt = typeof data.createdAt === 'string' ? Date.parse(data.createdAt) : NaN
  if (!Number.isFinite(createdAt)) return invalid('createdAt')
  const age = now() - createdAt
  if (age > LAUNCH_MAX_AGE_MS) return { ok: false, reason: 'expired' }
  if (age < -LAUNCH_FUTURE_TOLERANCE_MS) return invalid('createdAt')

  if (!isText(data.userId)) return invalid('userId')
  if (!isSafeSegment(data.org)) return invalid('org')
  if (!isSafeSegment(data.ds)) return invalid('ds')
  if (!isSafeFolder(data.folder)) return invalid('folder')

  const project = data.project ?? null
  if (project !== null && !(isSafeDatasetPath(project) && /\.websfm$/i.test(project))) return invalid('project')
  const gcpFile = data.gcpFile ?? null
  if (gcpFile !== null && !isSafeDatasetPath(gcpFile)) return invalid('gcpFile')

  if (!Array.isArray(data.photos) || data.photos.length > MAX_PHOTOS) return invalid('photos')
  // Either photos to make a project from, or a project that brings its own.
  if ((project === null) === (data.photos.length === 0)) return invalid('photos')
  const photos = data.photos.map(photoOf)
  if (photos.includes(null) || new Set(photos.map((p) => p.path)).size !== photos.length) return invalid('photos')

  const limits = limitsOf(data.limits, project !== null)
  if (!limits) return invalid('limits')

  // Beside the limits, not in them: what their memory budget counts. 'tab': the whole
  // tab; absent: the working memory of one step.
  const scope = data.memBudgetScope === 'tab' ? { memBudgetScope: 'tab' } : {}

  const { version, userId, org, ds, folder } = data
  return {
    ok: true,
    record: {
      version,
      createdAt: data.createdAt,
      userId,
      org,
      ds,
      folder,
      photos,
      gcpFile,
      project,
      limits,
      ...scope,
    },
  }
}

/** The record of a launch id, read through `getItem` (localStorage, or a fake). */
export function readLaunchRecord(id, { getItem, now }) {
  const key = launchStorageKey(id)
  return parseLaunchRecord(key ? getItem(key) : null, { now })
}
