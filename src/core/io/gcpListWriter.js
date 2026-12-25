// The `gcp_list.txt` format of OpenDroneMap, written (core/io/odmGcp.js reads it and
// describes it). The format knows a photo by its file name alone, so the original names
// are written, and nothing is written when two photos with marks share one.
//
// Pure: plain data in, plain data out.

import { isGeographic } from '../crs.js'
import { normalizeGcpRole } from './gcp.js'
import { basename } from './nameMatch.js'
import { CHECK_PREFIX, parseOdmRow } from './odmGcp.js'

export class GcpListError extends Error {
  /**
   * @param {'sameOriginalName'|'unsupportedCrs'} code
   * @param {{ photos?: { originalName: string, photos: { id: *, name: string, datasetPath: string|null }[] }[],
   *   crs?: string }} [details]
   */
  constructor(code, details = {}) {
    super(
      code === 'sameOriginalName'
        ? `Photos with marks share a file name: ${details.photos
            .map((d) => `${d.originalName} (${d.photos.map((p) => p.datasetPath ?? p.name).join(', ')})`)
            .join('; ')}`
        : `No coordinate-system line can be written for ${details.crs}`,
    )
    this.name = 'GcpListError'
    this.code = code
    this.photos = details.photos ?? []
    this.crs = details.crs ?? null
  }
}

// 1e-4 m and 1e-9 degrees, without trailing zeros.
const fixed = (value, decimals) =>
  value
    .toFixed(decimals)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')
const PROJECTED_DECIMALS = 4
const GEOGRAPHIC_DECIMALS = 9
const PIXEL_DECIMALS = 2

function projectionLine(crs, def) {
  if (/^EPSG:\d+$/.test(crs)) return crs
  const proj = def ?? crs
  if (typeof proj === 'string' && proj.startsWith('+proj=')) return proj.replace(/\s+/g, ' ').trim()
  throw new GcpListError('unsupportedCrs', { crs })
}

// Quoted only when the reader would not get the name back as it is.
const photoCell = (name) => (parseOdmRow(`0 0 0 0 0 ${name} point`).photo === name ? name : `"${name}"`)

// A point name is one word (other tools split the line at spaces), unique in the file,
// and starts with `CHK-` exactly when the point is a check point.
function pointName(gcp, taken) {
  const prefix = normalizeGcpRole(gcp.role) === 'check' ? CHECK_PREFIX : ''
  const word =
    String(gcp.name ?? '')
      .replace(/"/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .replace(/^(CHK-)+/i, '')
      .replace(/^#+/, '') || 'GCP'
  let name = `${prefix}${word}`
  for (let n = 2; taken.has(name); n++) name = `${prefix}${word}-${n}`
  taken.add(name)
  const asGiven = name === gcp.name || name === `${prefix}${gcp.name}`
  return { name, renamed: !asGiven }
}

const marked = (o) => Number.isFinite(o?.px) && Number.isFinite(o?.py)

// Why a point has no place in the file, or null.
function skipReason(gcp) {
  if (gcp.enabled === false) return 'disabled'
  if (normalizeGcpRole(gcp.role) === 'marker' || !Number.isFinite(gcp.x) || !Number.isFinite(gcp.y)) return 'noPosition'
  return Number.isFinite(gcp.z) ? null : 'noHeight'
}

/**
 * The GCP marks of a project as a `gcp_list.txt`.
 * @param {object} input
 * @param {object[]} input.gcps    useGcpsStore records, coordinates in `crs`
 * @param {{ id: *, name: string, originalName?: string, datasetPath?: string }[]} input.images
 * @param {string} input.crs       the CRS of the GCPs
 * @param {string|null} [input.def] its PROJ string, for a CRS without an EPSG code
 * @returns {{ text: string, points: number, marks: number, unassigned: number,
 *   skipped: { name: string, reason: 'disabled'|'noPosition'|'noHeight'|'noMarks' }[],
 *   renamed: { from: string, to: string }[], spacedPhotoNames: string[] }}
 *   `unassigned` counts the marks left out because no photo is chosen for them;
 *   `spacedPhotoNames` are names that tools which split lines at spaces cannot read
 * @throws {GcpListError}
 */
export function writeGcpList({ gcps, images, crs, def = null }) {
  const header = projectionLine(crs, def)
  const geographic = isGeographic(crs) || /\+proj=(longlat|latlong)\b/.test(header)
  const decimals = geographic ? GEOGRAPHIC_DECIMALS : PROJECTED_DECIMALS
  const byId = new Map((images ?? []).map((img) => [img.id, img]))
  const points = [],
    skipped = [],
    photosByName = new Map()
  let unassigned = 0
  for (const gcp of gcps ?? []) {
    const reason = skipReason(gcp)
    if (reason) {
      skipped.push({ name: gcp.name, reason })
      continue
    }
    const all = (gcp.observations ?? []).filter(marked)
    const marks = all.filter((o) => byId.has(o.imageId))
    unassigned += all.length - marks.length + (gcp.pendingMarks?.length ?? 0)
    if (!marks.length) {
      skipped.push({ name: gcp.name, reason: 'noMarks' })
      continue
    }
    for (const o of marks) {
      const img = byId.get(o.imageId)
      const originalName = basename(img.originalName || img.name)
      if (!photosByName.has(originalName)) photosByName.set(originalName, new Map())
      photosByName.get(originalName).set(img.id, img)
    }
    points.push({ gcp, marks })
  }
  const shared = [...photosByName]
    .filter(([, photos]) => photos.size > 1)
    .map(([originalName, photos]) => ({
      originalName,
      photos: [...photos.values()].map((p) => ({ id: p.id, name: p.name, datasetPath: p.datasetPath ?? null })),
    }))
  if (shared.length) throw new GcpListError('sameOriginalName', { photos: shared })

  const taken = new Set(),
    renamed = [],
    lines = [header]
  let count = 0
  for (const { gcp, marks } of points) {
    const { name, renamed: changed } = pointName(gcp, taken)
    if (changed) renamed.push({ from: gcp.name, to: name })
    const place = [fixed(gcp.x, decimals), fixed(gcp.y, decimals), fixed(gcp.z, PROJECTED_DECIMALS)]
    for (const o of marks) {
      const img = byId.get(o.imageId)
      const photo = photoCell(basename(img.originalName || img.name))
      lines.push([...place, fixed(o.px, PIXEL_DECIMALS), fixed(o.py, PIXEL_DECIMALS), photo, name].join('\t'))
      count++
    }
  }
  return {
    text: `${lines.join('\n')}\n`,
    points: points.length,
    marks: count,
    unassigned,
    skipped,
    renamed,
    spacedPhotoNames: [...photosByName.keys()].filter((n) => /\s/.test(n)),
  }
}
