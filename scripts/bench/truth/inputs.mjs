// The true inputs that are made before the run: the sparse model, the camera positions and
// the clouds, from a survey's truth and from what a complete run of it says about its
// features, its density and its noise.

import { existsSync } from 'node:fs'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { facingUp, inside, outline, readMesh } from '../score/lib/mesh.mjs'
import { modelToEnu, readJson, readRun } from '../score/lib/inputs.mjs'
import { addNoise, measureNoise, sampleTrueCloud, writeCloudPly } from './cloud.mjs'
import { openSurvey } from './survey.mjs'
import { readTies, trueTies, writeColmapModel } from './ties.mjs'

const PHOTO = /^\.(jpe?g|png|tiff?)$/i

/** The photos of a folder, by name. */
export const photosIn = async (dir) => (await readdir(dir)).filter((f) => PHOTO.test(extname(f))).sort()

/**
 * A complete run's folder: its config, its record, the prefix of its files. Refused when it
 * lacks what a true input is made with.
 */
export async function readChain(dir) {
  const prefix = join(dir, 'run')
  const config = await readJson(join(dir, 'config.json'))
  const record = await readJson(`${prefix}.json`)
  if (!record.finishedAt) throw new Error(`${dir}: the run did not finish`)
  for (const [file, key] of [
    ['ties.bin', 'exportTies'],
    ['cameras.json', 'exportCameras'],
  ])
    if (!existsSync(`${prefix}.${file}`)) throw new Error(`${dir} has no run.${file}: run it with "${key}": true`)
  return { dir, prefix, config, record, run: await readRun(`${prefix}.cameras.json`) }
}

/** The file positions of the true cameras, as the bench reads a reference: file lat lon h σ. */
export function positionTable(survey, photos) {
  const rows = photos.map((name) => {
    const g = survey.enu.toGeodetic(survey.camera(name).C)
    return [name, g.lat.toFixed(10), g.lon.toFixed(10), g.h.toFixed(4), 0.001, 0.001, 0.001].join('\t')
  })
  return rows.join('\n') + '\n'
}

/** The points of a run's dense sample (its model frame) in the truth's east-north-up. */
export async function sampleInTruthFrame(chain, origin) {
  const bytes = await readFile(`${chain.prefix}.dense-sample.bin`)
  const values = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length))
  const map = modelToEnu(chain.run, origin)
  const pos = new Float32Array(values.length / 2),
    nrm = new Float32Array(values.length / 2)
  for (let i = 0, k = 0; i < values.length; i += 6, k += 3) {
    pos.set(map.point(values.subarray(i, i + 3)), k)
    const n = map.direction(values.subarray(i + 3, i + 6))
    const length = Math.hypot(...n)
    nrm.set(
      n.map((v) => v / length),
      k,
    )
  }
  return { pos, nrm }
}

// The sample's points inside the outline of the true cameras: the scored area.
function insideOutline({ pos, nrm }, survey) {
  const hull = outline(Float64Array.from([...survey.cameras.values()].flatMap((c) => c.C)))
  const keep = []
  for (let i = 0; i < pos.length; i += 3) if (inside(hull, pos[i], pos[i + 1])) keep.push(i)
  const pick = (a) => Float32Array.from(keep.flatMap((i) => [a[i], a[i + 1], a[i + 2]]))
  return { pos: pick(pos), nrm: pick(nrm) }
}

/**
 * Makes in `dir` what the run of the true inputs reads: `colmap/`, `positions.tsv` and, for
 * the stages of `needs`, `cloud.ply` and `cloud-noisy.ply`.
 *
 * @param needs  {cloud: boolean, noise: boolean}
 * → what was made, for the record, and the files by name
 */
export async function prepare({ chain, truthDir, dir, needs }) {
  const survey = await openSurvey(truthDir)
  const photos = await photosIn(chain.config.images)
  const made = {}

  const ties = await readTies(chain.prefix)
  const points = await trueTies(ties, chain.run.cameras, survey)
  const cameras = Object.fromEntries(photos.map((name) => [name, survey.camera(name)]))
  await writeColmapModel(join(dir, 'colmap'), { cameras, lens: survey.lens, points })
  made.tiePoints = { run: ties.length, true: points.length }
  made.tieViews = {
    run: ties.reduce((n, t) => n + t.views.length, 0),
    true: points.reduce((n, t) => n + t.views.length, 0),
  }
  await writeFile(join(dir, 'positions.tsv'), positionTable(survey, photos))

  if (!needs.cloud) return { made, survey, photos }
  const said = await readJson(`${chain.prefix}.dense-sample.json`)
  const { scale } = modelToEnu(chain.run, survey.origin)
  made.mergeCell = said.mergeCell * scale
  const sample = await sampleTrueCloud(survey, { spacing: made.mergeCell })
  made.cloudPoints = { run: said.count, true: sample.count }
  await writeCloudPly(join(dir, 'cloud.ply'), sample)
  if (needs.noise) {
    const surface = facingUp(await readMesh(join(truthDir, 'mesh.ply')))
    made.noise = measureNoise(insideOutline(await sampleInTruthFrame(chain, survey.origin), survey), surface)
    await writeCloudPly(join(dir, 'cloud-noisy.ply'), addNoise(sample, made.noise))
  }
  return { made, survey, photos, sample }
}
