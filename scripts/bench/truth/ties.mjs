// The sparse model that a stage starts from, as COLMAP text for the app's import: the true
// cameras with the tie points that a perfect reconstruction would give for the features of
// the run (every point on the true surface, every observation exactly where the true camera
// sees it). Also the run's own cameras with a planted error, to prove that the measures see
// one.

import { mkdir, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { rotationToQuat, serializeColmapModelParts } from '../../../src/core/io/colmapModel.js'
import { distortPixel } from '../../../src/core/sfm/distortion.js'
import { stem } from '../ref/ref-score.mjs'
import { depthAt, photoPixel, pointAt } from '../score/lib/camera.mjs'
import { productFrame } from '../score/lib/inputs.mjs'
import { cameraPoint, worldPoint } from './survey.mjs'

// A run's observation that lies further than this from where the true cameras see the true
// point, in pixels of the photo, is not of that point: a wrong match.
const SAME_FEATURE_PX = 4
// A point is seen by a camera when the true depth there is the point's own, within this share.
const VISIBLE = 0.01
const MIN_VIEWS = 2

/** `<prefix>.ties.{bin,json}` of a run (the bench's exportTies) → [{xyz, views: [{name, x, y}]}]. */
export async function readTies(prefix) {
  const { photos, points } = JSON.parse(await readFile(`${prefix}.ties.json`, 'utf8'))
  const bytes = await readFile(`${prefix}.ties.bin`)
  const values = new Float64Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length))
  const out = []
  let k = 0
  for (let i = 0; i < points; i++) {
    const xyz = [values[k], values[k + 1], values[k + 2]]
    const n = values[k + 3]
    k += 4
    const views = []
    for (let j = 0; j < n; j++, k += 3) views.push({ name: photos[values[k]], x: values[k + 1], y: values[k + 2] })
    out.push({ xyz, views })
  }
  if (k !== values.length) throw new Error(`${prefix}.ties.bin does not hold the ${points} points of its index`)
  return out
}

/** Where a run's photo recorded the pinhole pixel (x, y) of its model: through its own lens. */
export function recordedPixel(camera, x, y) {
  const p = camera.dist ? distortPixel(x, y, camera.K, camera.dist) : { x, y }
  return [p.x, p.y]
}

/**
 * The run's tie points on the true surface. A point's place is the true surface under one of
 * its observations; the others stay when the true camera sees that place, and sees it where
 * the run saw its feature. → [{xyz (ENU), views: [{name, x, y (true recorded pixel)}]}]
 *
 * @param ties  the run's points
 * @param cameras  Map stem → the run's camera, for its lens
 */
export async function trueTies(ties, cameras, survey) {
  const { lens } = survey
  // Photo by photo, so that each true depth plane is read once.
  const names = [...new Set(ties.flatMap((t) => t.views.map((v) => v.name)))].sort()
  const state = ties.map((t) => ({
    views: t.views.map((v) => {
      const camera = cameras.get(stem(v.name))
      if (!camera) throw new Error(`the run has no camera for "${v.name}"`)
      return { name: v.name, seen: recordedPixel(camera, v.x, v.y), place: null }
    }),
  }))
  const byName = new Map(names.map((n) => [n, []]))
  for (const s of state) for (const v of s.views) byName.get(v.name).push(v)
  // Each observation's own place on the true surface.
  for (const name of names) {
    const plane = await survey.depth(name)
    const camera = survey.camera(name)
    for (const v of byName.get(name)) {
      const z = depthAt(plane, lens.width, lens.height, v.seen[0], v.seen[1])
      if (!(z > 0)) continue
      v.place = worldPoint(camera, ...pointAt(lens, v.seen[0], v.seen[1], z))
    }
  }
  // Which observations each place of a point agrees with, checked photo by photo.
  for (const s of state) s.agree = s.views.map(() => [])
  const asks = new Map(names.map((n) => [n, []]))
  for (const s of state) for (const [j, v] of s.views.entries()) asks.get(v.name).push({ s, j })
  for (const name of names) {
    const plane = await survey.depth(name)
    const camera = survey.camera(name)
    for (const { s, j } of asks.get(name)) {
      const seen = s.views[j].seen
      for (const [k, other] of s.views.entries()) {
        if (!other.place) continue
        const p = cameraPoint(camera, other.place)
        const at = photoPixel(lens, p)
        if (!at || Math.hypot(at[0] - seen[0], at[1] - seen[1]) > SAME_FEATURE_PX) continue
        const z = depthAt(plane, lens.width, lens.height, at[0], at[1])
        if (z > 0 && Math.abs(z - p[2]) <= VISIBLE * z) s.agree[k].push({ name, x: at[0], y: at[1] })
      }
    }
  }
  const out = []
  for (const s of state) {
    let best = 0
    for (let k = 1; k < s.views.length; k++) if (s.agree[k].length > s.agree[best].length) best = k
    if (s.agree[best]?.length >= MIN_VIEWS) out.push({ xyz: s.views[best].place, views: s.agree[best] })
  }
  return out
}

/** The run's tie points as its own model holds them, in its frame. */
export function runTies(ties, cameras) {
  return ties.map((t) => ({
    xyz: t.xyz,
    views: t.views.map((v) => {
      const [x, y] = recordedPixel(cameras.get(stem(v.name)), v.x, v.y)
      return { name: v.name, x, y }
    }),
  }))
}

export const PLANTS = {
  // Every camera the same way to the east, in metres of the products' frame.
  shift: { metres: 0.2 },
  // Every camera turned about its own x axis.
  tilt: { degrees: 0.05 },
}

const rotationX = (a) => [
  [1, 0, 0],
  [0, Math.cos(a), -Math.sin(a)],
  [0, Math.sin(a), Math.cos(a)],
]
const times = (A, B) => A.map((row) => [0, 1, 2].map((j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]))
const apply = (A, v) => A.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2])

/**
 * The cameras of a run (name → {R, t, …}, its own frame) with the planted error `plant`,
 * 'none', 'shift' or 'tilt'. `run`: the run's model with its georeference, which says which
 * way east is in its frame.
 */
export function plantedCameras(cameras, plant, run) {
  if (plant === 'none') return cameras
  if (!PLANTS[plant]) throw new Error(`unknown planted error "${plant}": ${Object.keys(PLANTS).join(' or ')}`)
  let move = null
  if (plant === 'shift') {
    const frame = productFrame(run)
    const origin = frame.toCrs([0, 0, 0])
    const east = frame.toModel([origin[0] + PLANTS.shift.metres, origin[1], origin[2]])
    move = east
  }
  return Object.fromEntries(
    Object.entries(cameras).map(([name, camera]) => {
      const { R, t } = camera
      if (move) {
        // t = −R·C, so a centre moved by d gives t − R·d.
        const d = apply(R, move)
        return [name, { ...camera, t: t.map((v, i) => v - d[i]) }]
      }
      // About the camera's own centre: R' = Rx·R, t' = Rx·t.
      const turn = rotationX((PLANTS.tilt.degrees * Math.PI) / 180)
      return [name, { ...camera, R: times(turn, R), t: apply(turn, t) }]
    }),
  )
}

/** COLMAP's lens parameters for a Brown lens: its pixel centres lie half a pixel further on. */
export const colmapLens = ({ fx, fy, cx, cy, k1 = 0, k2 = 0, k3 = 0, p1 = 0, p2 = 0 }) => ({
  model: 'FULL_OPENCV',
  params: [fx, fy, cx + 0.5, cy + 0.5, k1, k2, p1, p2, k3, 0, 0, 0],
})

/**
 * cameras.txt, images.txt and points3D.txt in `dir`, written by the app's own COLMAP writer.
 * `cameras`: name → {R, t, lens?}; a camera without a lens of its own has `lens`
 * {width, height, fx, …}. `points`: [{xyz, views: [{name, x, y}]}], pixel centres at whole
 * numbers.
 */
export async function writeColmapModel(dir, { cameras, lens, points }) {
  const lenses = new Map()
  const lensId = (own) => {
    const camera = { ...colmapLens(own), width: own.width, height: own.height }
    const key = JSON.stringify(camera)
    if (!lenses.has(key)) lenses.set(key, { cameraId: lenses.size + 1, ...camera })
    return lenses.get(key).cameraId
  }
  const images = Object.entries(cameras).map(([name, camera], i) => ({
    imageId: i + 1,
    q: rotationToQuat(camera.R),
    t: camera.t,
    cameraId: lensId(camera.lens ?? lens),
    name,
    points2D: [],
  }))
  const byName = new Map(images.map((im) => [stem(im.name), im]))
  const points3D = []
  for (const { xyz, views } of points) {
    const point3dId = points3D.length + 1
    const seen = views.filter((v) => byName.has(stem(v.name)))
    if (seen.length < MIN_VIEWS) continue
    const track = seen.map((v) => {
      const image = byName.get(stem(v.name))
      return [image.imageId, image.points2D.push([v.x + 0.5, v.y + 0.5, point3dId]) - 1]
    })
    points3D.push({ point3dId, xyz, rgb: [128, 128, 128], error: 0, track })
  }
  const model = { cameras: [...lenses.values()], images, points3D }
  await mkdir(dir, { recursive: true })
  for (const [name, parts] of Object.entries(serializeColmapModelParts(model))) {
    const file = await open(join(dir, name), 'w')
    try {
      for (const part of parts) await file.write(part)
    } finally {
      await file.close()
    }
  }
  return { cameras: images.length, lenses: lenses.size, points: points3D.length }
}
