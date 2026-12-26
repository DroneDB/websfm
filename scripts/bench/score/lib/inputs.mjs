// One adapter per kind of camera input, so a change of an export is a change here only.
// The shapes are described in ../README.md. Photos are matched by name without folder and
// extension, in lower case.

import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import exifr from 'exifr'
import { frameFromSimilarity } from '../../../../src/core/products/georef.js'
import { cameraCenter } from '../../../../src/core/sfm/geometry.js'
import { loadReference } from '../../lib/reference.mjs'
import { stem } from '../../ref/ref-score.mjs'
import { crsFrame, enuFrame } from './frames.mjs'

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

/**
 * A run's cameras export (`<out>.cameras.json`) and, when there is one, its bench result
 * (`<out>.json`), whose `recon` stage says what an older export leaves out.
 * → { cameras: Map stem → {R, t, C, K, dist, …}, georef: {crs, method, verticalDatum, sim}|null,
 *     positionsInSolve: words|null, positionsHeld: boolean|null (not recorded), result, file }
 */
export function runModel(doc, { result = null, stage = 'recon', what = "the run's cameras file" } = {}) {
  if (!doc?.cameras || doc.origin) throw new Error(`${what} is not a cameras export of a run ({georef, cameras})`)
  const recon = result?.stages?.[stage.replace(/^[^:]*/, 'recon')] ?? result?.stages?.recon
  const inSolve = doc.positionsInSolve ?? recon?.positionsInSolve ?? null,
    priors = doc.posePriors ?? recon?.posePriors ?? null
  // The bench result has the number of priors, the export {on, count}.
  const said = [
    inSolve == null ? null : inSolve !== 'none',
    priors == null ? null : typeof priors === 'number' ? priors > 0 : priors.on && priors.count > 0,
  ].filter((v) => v != null)
  return {
    cameras: byStem(
      Object.entries(doc.cameras).map(([name, c]) => [name, { ...c, C: cameraCenter(c) }]),
      what,
    ),
    georef: doc.georef?.sim && doc.georef.crs ? doc.georef : null,
    positionsInSolve: inSolve,
    positionsHeld: said.length ? said.some(Boolean) : null,
    result,
    file: what,
  }
}

/**
 * A run by its bench result or its cameras export. A result names the export of each stage;
 * without `stage` ('recon', 'recon:<tag>', 'georef' …) the last one is read.
 */
export async function readRun(path, stage = null) {
  if (path.endsWith('.cameras.json')) {
    const beside = path.replace(/\.cameras\.json$/, '.json')
    return runModel(await readJson(path), { result: existsSync(beside) ? await readJson(beside) : null, what: path })
  }
  const result = await readJson(path)
  const tagOf = (name) => (name.includes(':') ? `.${name.split(':')[1]}` : '')
  const exports = Object.entries(result.stages ?? {}).filter(
    ([name, s]) => s?.exportCameras?.file && (!stage || name === stage),
  )
  if (new Set(exports.map(([name]) => tagOf(name))).size > 1)
    throw new Error(`${path} holds the runs ${exports.map(([n]) => n).join(', ')}: name the .cameras.json of one`)
  const [from, written] = exports.at(-1) ?? [stage ?? 'recon', null]
  // Beside the result first: the folder of a run may have been copied or moved since.
  const beside = written
    ? join(dirname(path), basename(written.exportCameras.file))
    : path.replace(/\.json$/, `${tagOf(from)}.cameras.json`)
  const file = [beside, written?.exportCameras.file].find((f) => f && existsSync(f))
  if (!file) throw new Error(`${path} has no cameras export (${beside}): run the bench with exportCameras`)
  return runModel(await readJson(file), { result, stage: from, what: file })
}

/**
 * The lens of a camera with its photo's size: a truth camera's, or a run's K and dist. What
 * else can lie between a run's pinhole pixel and the photo's is refused, not left out.
 */
export function lensOf(camera, name) {
  if (camera.lens) return camera.lens
  for (const part of ['selfCal', 'fiducial', 'refraction'])
    if (camera[part] != null) throw new Error(`the camera of "${name}" has a ${part} model, which is not applied here`)
  if (!camera.K || !(camera.width > 0 && camera.height > 0))
    throw new Error(`the camera of "${name}" has no lens (K, width and height)`)
  return { width: camera.width, height: camera.height, ...camera.K, ...camera.dist }
}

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
