// One adapter per kind of camera input, so a change of an export is a change here only.
// The shapes are described in ../README.md. Photos are matched by name without folder and
// extension, in lower case.

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import exifr from 'exifr'
import { frameFromSimilarity } from '../../../../src/core/products/georef.js'
import { cameraCenter } from '../../../../src/core/sfm/geometry.js'
import { hasMovingShutter } from '../../../../src/core/sfm/rollingShutter.js'
import { loadReference } from '../../lib/reference.mjs'
import { stem } from '../../ref/ref-score.mjs'
import { between, crsFrame, enuFrame } from './frames.mjs'
import { inside, outline } from './mesh.mjs'

export const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

/** name → camera, keyed by photo stem; two photos of one stem are an error. */
export function byStem(entries, what) {
  const out = new Map()
  for (const [name, value] of entries) {
    const key = stem(name.split('/').pop())
    if (out.has(key)) throw new Error(`${what}: two photos are called "${key}"`)
    out.set(key, value)
  }
  return out
}

/** The cameras of a run, refused when a number of a pose is missing: it would be read as 0. */
export function wholePoses(cameras, what = 'the run') {
  for (const [name, { R, t, C = [] }] of cameras)
    if (![...R.flat(), ...t, ...C].every(Number.isFinite))
      throw new Error(`${what}: the pose of "${name}" has a number missing`)
  return cameras
}

/**
 * A run's cameras export (`<out>[.<tag>].cameras.json`, ../README.md ▸ Inputs) with the bench
 * result that names it, if any.
 * → { cameras: Map stem → {R, t, C, K, dist, …}, georef: {crs, method, verticalDatum, sim}|null,
 *     positionsInSolve: words, or null: the run cannot know, result, file }
 */
export function runModel(doc, { result = null, what = "the run's cameras file" } = {}) {
  if (!doc?.cameras || doc.georef === undefined || doc.positionsInSolve === undefined)
    throw new Error(`${what} is not a cameras export of this bench ({positionsInSolve, georef, cameras})`)
  return {
    cameras: wholePoses(
      byStem(
        Object.entries(doc.cameras).map(([name, c]) => [name, { ...c, C: cameraCenter(c) }]),
        what,
      ),
      what,
    ),
    georef: doc.georef,
    positionsInSolve: doc.positionsInSolve,
    result,
    file: what,
  }
}

// The cameras exports a bench result records: [stage, path]. The one after `georef` replaces
// that of `recon` with the same tag, so two stages may name one file.
const camerasExports = (result) =>
  Object.entries(result.stages ?? {}).flatMap(([name, s]) => (s?.exportCameras ? [[name, s.exportCameras.file]] : []))

// The result that names this cameras export: <out>.json, for a tagged file too.
async function resultOf(path) {
  const out = path.replace(/\.cameras\.json$/, '')
  for (const prefix of [out, out.replace(/\.[^./]*$/, '')]) {
    if (!existsSync(`${prefix}.json`)) continue
    const result = await readJson(`${prefix}.json`)
    if (camerasExports(result).some(([, file]) => basename(file) === basename(path))) return result
  }
  return null
}

/**
 * A run by its cameras export or by its bench result, which names the exports. A result with
 * more than one of them needs `stage` ('recon', 'recon:<tag>', 'georef:<tag>' …).
 */
export async function readRun(path, stage = null) {
  if (path.endsWith('.cameras.json'))
    return runModel(await readJson(path), { result: await resultOf(path), what: path })
  const result = await readJson(path)
  const exports = camerasExports(result).filter(([name]) => !stage || name === stage)
  if (!exports.length)
    throw new Error(`${path} names no cameras export${stage ? ` of ${stage}` : ''}: run the bench with exportCameras`)
  const [file, ...others] = new Set(exports.map(([, f]) => f))
  if (others.length)
    throw new Error(`${path} has the cameras of ${exports.map(([n]) => n).join(', ')}: name the .cameras.json of one`)
  // Beside the result first: the folder of a run may have been copied or moved since.
  const beside = join(dirname(path), basename(file))
  const found = existsSync(beside) ? beside : file
  return runModel(await readJson(found), { result, what: found })
}

// What a camera of a run may carry: its pose and size, what lensOf applies, and what says
// nothing of where the photo shows a point. Anything else is refused, a new field too.
const CAMERA_FIELDS = new Set(['R', 't', 'C', 'K', 'dist', 'rs', 'width', 'height', 'centerProject'])

/**
 * Everything between the camera frame and the photo's pixel: a truth camera's lens, or a
 * run's K and dist with the photo's size and, for a rolling shutter that moved, `shutter`:
 * the app's `rs` with its velocity in the camera frame (lib/camera.mjs photoPixel).
 */
export function lensOf(camera, name) {
  if (camera.lens) return camera.lens
  for (const [field, value] of Object.entries(camera))
    if (value != null && !CAMERA_FIELDS.has(field))
      throw new Error(`the camera of "${name}" has "${field}", which is not applied here`)
  if (!camera.K || !(camera.width > 0 && camera.height > 0))
    throw new Error(`the camera of "${name}" has no lens (K, width and height)`)
  const { R, rs } = camera
  return {
    width: camera.width,
    height: camera.height,
    ...camera.K,
    ...camera.dist,
    ...(hasMovingShutter(camera)
      ? { shutter: { ...rs, v: R.map((r) => r[0] * rs.v[0] + r[1] * rs.v[1] + r[2] * rs.v[2]) } }
      : {}),
  }
}

/** The SHA-256 of a file, which names a truth or a reference whatever its path. */
export const fileSha256 = async (path) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex')

/** Which zero the heights of the two sides count from; `same` is null when one is not known. */
export function heightDatums(reference, run) {
  const known = (d) => (d && d !== 'unknown' ? d : null)
  const [a, b] = [known(reference), known(run)]
  return { reference: a, run: b, same: a && b ? a === b : null }
}

/** The truth's cameras file → { origin, crs, lens, cameras: Map stem → {R, C, t} }. */
export function camerasFile(doc, what = 'the cameras file') {
  if (!doc?.origin || !doc.cameras) throw new Error(`${what} has no origin and cameras`)
  const entries = Object.entries(doc.cameras).map(([name, { R, C }]) => {
    const t = R.map((row) => -(row[0] * C[0] + row[1] * C[1] + row[2] * C[2]))
    return [name, { R, C, t, lens: doc.lens }]
  })
  return { origin: doc.origin, crs: doc.crs ?? null, lens: doc.lens ?? null, cameras: byStem(entries, what) }
}

export const readCameras = async (path) => camerasFile(await readJson(path), path)

/**
 * Whether a place of the rasters' CRS lies inside the outline of the truth's camera
 * positions: the surveyed area that a score is over, which no run can change.
 */
export function insideCameras(file) {
  if (!file.crs) throw new Error('the cameras file names no CRS of the rasters')
  const toCrs = between(enuFrame(file.origin), crsFrame(file.crs))
  const hull = outline(Float64Array.from([...file.cameras.values()].flatMap((c) => toCrs(c.C))))
  return (x, y) => inside(hull, x, y)
}

const NO_GEOREF = "the run's cameras file has no georeference, so its frame is unknown"

/**
 * The frame of a run's products: its SfM points to the CRS of the rasters and back, from
 * the georeference the run exports.
 */
export function productFrame(run) {
  if (!run.georef) throw new Error(NO_GEOREF)
  const f = frameFromSimilarity(run.georef.sim, run.georef.crs)
  return { crs: run.georef.crs, toCrs: (p) => f.fromSfm(p), toModel: (p) => f.toSfm(p) }
}

/**
 * A run's model frame to east-north-up about `origin` through its georeference, as one affine
 * map (over a survey the projection is straight to well under a millimetre): points by
 * `point`, directions by `direction`, `scale` metres a unit of the model.
 */
export function modelToEnu(run, origin) {
  const frame = productFrame(run)
  const to = between(crsFrame(frame.crs), enuFrame(origin))
  const place = (p) => to(frame.toCrs(p))
  const at = place([0, 0, 0])
  const axes = [0, 1, 2].map((k) => place([0, 1, 2].map((i) => (i === k ? 100 : 0))).map((v, i) => (v - at[i]) / 100))
  const direction = (d) => at.map((_, i) => axes[0][i] * d[0] + axes[1][i] * d[1] + axes[2][i] * d[2])
  return { point: (p) => direction(p).map((v, i) => v + at[i]), direction, scale: Math.hypot(...axes[0]) }
}

/** A run's model points as geodetic positions, or the reason why they cannot be. */
export function runGeodetic(run) {
  if (!run.georef) return { reason: NO_GEOREF }
  const frame = productFrame(run),
    crs = crsFrame(frame.crs)
  return { toGeodetic: (p) => crs.toGeodetic(frame.toCrs(p)) }
}

export const camerasGeodetic = (file) => ({ toGeodetic: enuFrame(file.origin).toGeodetic })

/** Positions from a reference file (heights ellipsoidal unless it says otherwise): the bench's JSON {positions} or its "file lat lon h" table. */
export async function referencePositions(path) {
  if (path.endsWith('.json')) {
    const doc = await readJson(path)
    if (!doc.positions) throw new Error(`${path} has no positions`)
    return {
      positions: byStem(Object.entries(doc.positions), path),
      leverArm: doc.leverArm ?? null,
      verticalDatum: doc.verticalDatum,
    }
  }
  const ref = await loadReference({ cameras: path })
  return { positions: byStem(Object.entries(ref.positions), path), leverArm: null }
}

/** Positions from the EXIF GPS tags of a photo folder, as ref-score.mjs reads them. */
export async function exifPositions(dir) {
  const out = []
  for (const name of (await readdir(dir)).sort()) {
    if (!/\.(jpe?g|tiff?|png)$/i.test(name)) continue
    const file = join(dir, name)
    const g = await exifr.gps(file).catch(() => null)
    const alt = await exifr.parse(file, ['GPSAltitude', 'GPSAltitudeRef']).catch(() => null)
    if (!g || !Number.isFinite(g.latitude) || alt?.GPSAltitude == null) continue
    const below = alt.GPSAltitudeRef === 1 || alt.GPSAltitudeRef?.[0] === 1
    out.push([name, { lat: g.latitude, lon: g.longitude, alt: (below ? -1 : 1) * alt.GPSAltitude }])
  }
  if (!out.length) throw new Error(`no photo in ${dir} has a GPS position with an altitude`)
  return { positions: byStem(out, dir), leverArm: null }
}
