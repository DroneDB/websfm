// One adapter per kind of camera input, so a change of an export is a change here only.
// The shapes are described in ../README.md. Photos are matched by name without folder and
// extension, in lower case.

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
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
 * The cameras of a bench result (`<out>.json`), in its SfM frame.
 * → { cameras: Map stem → {R, t, C, K, lens?}, georef: {crs, sim}|null, posePriors,
 *     positionsInSolve, stages }
 */
export function runModel(result, stage = 'recon', what = 'the run output') {
  const r = result?.stages?.[stage]
  if (!r?.model) throw new Error(`${what} has no camera model at stages.${stage}.model`)
  return {
    cameras: byStem(
      Object.entries(r.model).map(([name, c]) => [name, { ...c, C: cameraCenter(c) }]),
      what,
    ),
    georef: r.georef?.sim && r.georef.crs ? r.georef : null,
    posePriors: r.posePriors ?? null,
    positionsInSolve: r.positionsInSolve ?? null,
    stages: result.stages,
  }
}

export const readRun = async (path, stage) => runModel(await readJson(path), stage, path)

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
 * The frame of a run's products: its SfM points to the CRS of the rasters and back, from
 * the georeference the run exports.
 */
export function productFrame(run) {
  if (!run.georef)
    throw new Error('the run output has no georeference (stages.recon.georef {crs, sim}), so its frame is unknown')
  const f = frameFromSimilarity(run.georef.sim, run.georef.crs)
  return { crs: run.georef.crs, toCrs: (p) => f.fromSfm(p), toModel: (p) => f.toSfm(p) }
}

/** A run's model points as geodetic positions, or the reason why they cannot be. */
export function runGeodetic(run) {
  if (!run.georef) return { reason: 'the run output has no georeference (stages.recon.georef {crs, sim})' }
  const frame = productFrame(run),
    crs = crsFrame(frame.crs)
  return { toGeodetic: (p) => crs.toGeodetic(frame.toCrs(p)) }
}

export const camerasGeodetic = (file) => ({ toGeodetic: enuFrame(file.origin).toGeodetic })

/** Positions from a reference file: the bench's JSON {positions} or its "file lat lon h" table. */
export async function referencePositions(path) {
  if (path.endsWith('.json')) {
    const doc = await readJson(path)
    if (!doc.positions) throw new Error(`${path} has no positions`)
    return { positions: byStem(Object.entries(doc.positions), path), leverArm: doc.leverArm ?? null }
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
