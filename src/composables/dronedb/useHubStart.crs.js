// The coordinate system of a project that the Hub starts. A new project is in degrees, in
// which nothing can be georeferenced, and a user who comes from a dataset has no reason to
// look for that. So the system is chosen for them once, when the photos are there and
// before the GCP list is read into it.
import { crsAxisReason, crsInfo, crsTransformProblem, ensureProjection, isGeographic } from '../../core/crs.js'
import { findCrsRecord } from '../../core/crsRegistry.js'
import { formatLatLon, suggestProjectedCrs } from '../../core/crsSuggest.js'
import { exifLonLat } from '../../core/io/gpsTag.js'
import { parseOdmGcp } from '../../core/io/odmGcp.js'
import { pluralize } from '../../core/textFormat.js'
import { useFootprintsStore } from '../../stores/useFootprintsStore.js'
import { useGcpsStore } from '../../stores/useGcpsStore.js'
import { usePosesStore } from '../../stores/usePosesStore.js'

/** The system a new project has until one is chosen. */
export const NEW_PROJECT_CRS = 'EPSG:4326'

// The projected system a GCP list is in, or null: in degrees, without a code, or one
// that cannot be used here.
async function crsOfList(text) {
  const { crs: code } = parseOdmGcp(text)
  if (!code?.startsWith('EPSG:')) return null
  try {
    await ensureProjection(code)
  } catch {
    return null
  }
  if (isGeographic(code) || crsAxisReason(code) || crsTransformProblem(code)) return null
  const record = await findCrsRecord(code).catch(() => null)
  return { code, name: record?.name ?? crsInfo(code).name, source: 'gcps' }
}

/**
 * The projected system for a launched project: that of its GCP list, else the one of the
 * centre of the photos' GPS positions.
 * @param {{ current: string, photos: { meta?: object }[], gcpText?: string|null }} project
 * @returns {Promise<{ code: string, name: string, source: 'gcps'|'gps', lat?: number,
 *   lon?: number, count?: number }|null>} null: the system stays, because the user chose
 *   one or nothing says where the photos are
 */
export async function launchCrs({ current, photos, gcpText = null }) {
  if (current !== NEW_PROJECT_CRS) return null
  const ofList = gcpText == null ? null : await crsOfList(gcpText)
  if (ofList) return ofList
  const positions = photos
    .map((photo) => exifLonLat(photo.meta))
    .filter(Boolean)
    .map(([lon, lat]) => ({ lon, lat }))
  const suggestion = suggestProjectedCrs(positions)
  return suggestion && { ...suggestion, source: 'gps' }
}

/** Put the open project in `code`, with everything it stores in its system. */
export async function setLaunchCrs(projects, code) {
  await ensureProjection(code)
  await projects.setProjectCrs(projects.currentProjectId, code, async (from, to) => {
    await useGcpsStore().reprojectGcps(from, to)
    await useFootprintsStore().reprojectFootprints(from, to)
    await usePosesStore().reprojectPoses(from, to)
  })
}

/** The choice and what it was made from, for the log. */
export function crsChoiceText({ code, name, source, count, lat, lon }) {
  const from =
    source === 'gcps'
      ? 'the ground control list'
      : `the median of ${pluralize(count, 'GPS position')} at ${formatLatLon(lat, lon)}`
  return `Project CRS: ${NEW_PROJECT_CRS} → ${code} (${name}), from ${from}. Change it in Project Settings.`
}
