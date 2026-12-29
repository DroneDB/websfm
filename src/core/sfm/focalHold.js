// Whether a run's photos fix a lens group's focal length, and what the focal is held at
// when they do not. Pure.
//
// Over flat ground, photos that all look straight down leave the focal and the flying
// height to trade against each other: the fit is the same over a wide range of focals, and
// which one comes out follows from whatever the camera model leaves unexplained. The
// standard deviation bundle adjustment states does not see this (it takes the residuals
// for independent noise on a right model, and over tens of thousands of observations it
// comes out a fraction of a percent). What does separate such blocks is that deviation
// with the number of observations and the residual size taken out of it: the part that
// comes from the geometry alone, and so says how many pixels the focal moves for each
// pixel of error that does not average out. A ratio of pixels, it does not change when the
// photos are resized.

import { formatFocalPx } from './sensorFormats.js'
import { focalIsMeasured } from './selfCalSchedule.js'

/**
 * The geometric weakness of a solved focal: σf · √observations / median residual, a number
 * without a unit. Null when one of them is missing.
 */
export function focalWeakness({ sigmaPx, residualsPx }) {
  const n = residualsPx?.length ?? 0
  if (!(sigmaPx > 0) || !n) return null
  const median = Float64Array.from(residualsPx).sort()[n >> 1]
  return median > 0 ? (sigmaPx * Math.sqrt(n)) / median : null
}

// The sources resolveK reads off the photos' own tags, or guesses; every other source is a
// value the user put in the Sensors table, imported or marked (fiducials).
const FROM_TAGS = ['EXIF', 'focal ', 'default']
export const focalFromUser = (source) => !!source && !FROM_TAGS.some((s) => source.startsWith(s))

/**
 * What a group's focal is held at when its photos do not fix it, from the starting K
 * (`resolveK`) of one of its photos:
 *   'user'     the value the user gave (Sensors table, calibration, fiducials)
 *   'format'   the focal in mm over the camera model's sensor width (sensorFormats.js)
 *   'metadata' the starting value read off the photos' tags
 * Null when there is nothing to hold: the start is a guess and the model unknown.
 */
export function heldFocal({ K, meta, sensor = null }) {
  if (!K?.source) return null
  if (focalFromUser(K.source)) return { fx: K.fx, from: 'user' }
  const focalMm = sensor?.focal != null && sensor.focalUnit === 'mm' ? sensor.focal : meta?.focalLength
  const format = formatFocalPx(meta, focalMm)
  if (format) return { ...format, from: 'format' }
  return focalIsMeasured(K.source) ? { fx: K.fx, from: 'metadata' } : null
}

/**
 * The focal of every photo of a group that its photos do not fix, and the record that says
 * so. Each photo has its own value (another zoom, another 35 mm equivalent); one without any
 * takes the first that has one.
 *   photos    [{ img, K }]: the group's photos with their starting K
 *   heightPct { format, metadata }: how far heights can be off for each source, percent
 *   solved    { uuid, fx }: what the photos alone make of the focal of one of them. Where that
 *             is further from the metadata's value than metadata usually is, the metadata is
 *             in doubt, and the record says how far apart they are (`solvedFx`).
 * → { fxOf(uuid) | null when nothing can be held, record }
 */
export function heldFocals({ photos, heightPct, solved }) {
  const own = new Map(photos.map(({ img, K }) => [img.uuid, heldFocal({ K, meta: img.meta, sensor: img.sensor })]))
  const lead = [...own.values()].find(Boolean)
  if (!lead) return { fxOf: null, record: { held: false, from: 'none', fx: solved.fx, heightPct: null } }
  const fxOf = (uuid) => (own.get(uuid) ?? lead).fx
  const record = { held: true, ...lead, heightPct: heightPct[lead.from] ?? null }
  const ratio = solved.fx / fxOf(solved.uuid)
  const apart = Math.round(100 * Math.abs(ratio - 1))
  if (lead.from === 'metadata' && apart > record.heightPct)
    Object.assign(record, { heightPct: apart, solvedFx: lead.fx * ratio })
  return { fxOf, record }
}

const px = (v) => Math.round(v).toLocaleString('en')

/** The warning of the Sparse Model log for a group whose focal the photos do not fix. */
export function focalUnfixedNote(label, record) {
  const why = `Focal length of ${label} not fixed by these photos (a longer focal at a greater height fits them about as well)`
  if (record.from === 'none') {
    return (
      `${why}, and there is no other value to hold it at: the solved ${px(record.fx)} px can be off by a quarter or ` +
      'more, and the heights with it. Enter the focal length and sensor width in the Sensors table, or import a ' +
      'calibration (Import ▸ Calibration)'
    )
  }
  const what = {
    user: 'the value you gave',
    format: `the sensor width of the camera model (${record.focalMm} mm on ${record.widthMm} mm)`,
    metadata: 'the photos’ metadata',
  }[record.from]
  const doubt =
    record.solvedFx != null
      ? `Solved with the photos alone it comes to ${px(record.solvedFx)} px, so check the value in the metadata. `
      : ''
  const heights =
    record.heightPct == null
      ? 'Heights above the ground are as right as that value'
      : `Heights above the ground can be off by ${doubt ? '' : 'about '}${record.heightPct} %${doubt ? ' or more' : ''}`
  return (
    `${why}: held at ${px(record.fx)} px from ${what} instead of self-calibrated. ${doubt}${heights}. ` +
    'Oblique photos, GCPs at clearly different heights or a calibration (Import ▸ Calibration) fix it'
  )
}
