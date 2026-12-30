// Surveyed points as measured truth for a run: each is triangulated from fixed image marks
// with the run's cameras and compared with its survey, with no alignment at all. The points
// are checkpoints: the run never gets them. East, north and up are metres about the centre
// of the surveyed points, the run minus the survey.
//
//   node scripts/bench/score/checkpoints.mjs (--run <out.json> [--stage recon] | --cameras <cameras.json>)
//     --points <file: label lat lon h> --marks <marks.json> [--out x.json]
//
// marks.json is {label: {photo: [x, y, …]}} in the pixel-edge convention of the app's marks
// (pixel i covers [i, i + 1)).

import { markToCentrePx } from '../../../src/core/sfm/pixelConvention.js'
import { undistortPixel } from '../../../src/core/sfm/distortion.js'
import { cameraCenter, rowCamera } from '../../../src/core/sfm/geometry.js'
import { refineGcpPoint } from '../../../src/core/sfm/gcpTriangulation.js'
import { fitSimilarity } from '../../../src/core/products/georef.js'
import { loadReference } from '../lib/reference.mjs'
import { photoPixel } from './lib/camera.mjs'
import { required, runScorer } from './lib/cli.mjs'
import { enuFrame } from './lib/frames.mjs'
import { leastSquares, rotationAngle } from './lib/geometry.mjs'
import {
  byStem,
  camerasGeodetic,
  heightDatums,
  lensOf,
  readCameras,
  readJson,
  readRun,
  runGeodetic,
} from './lib/inputs.mjs'
import { summary } from './lib/stats.mjs'
import { domeOf, positionErrors } from './positions.mjs'

/** The fewest marks in registered photos that make a point count. */
export const MIN_MARKS = 3

const IDENTITY = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]

const toCamera = ({ R, t }, X) => R.map((r, i) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + t[i])

/** A mark of a camera: what triangulation needs of it, and its raw pixel. */
export function viewOf(camera, name, [x, y]) {
  const lens = lensOf(camera, name)
  const u = markToCentrePx(x),
    v = markToCentrePx(y)
  const pinhole = undistortPixel(u, v, lens, lens)
  // A rolling-shutter photo's mark is seen from where the camera was at the mark's row.
  return { name, u, v, lens, camera, px: pinhole.x, py: pinhole.y, cam: rowCamera(camera, v, u) }
}

// Where the rays of the views come closest: the start of the refinement.
function rayIntersection(views) {
  const rows = [],
    values = []
  for (const { cam, px, py, lens } of views) {
    const inCamera = [(px - lens.cx) / lens.fx, (py - lens.cy) / lens.fy, 1]
    const ray = [0, 1, 2].map((i) => cam.R[0][i] * inCamera[0] + cam.R[1][i] * inCamera[1] + cam.R[2][i] * inCamera[2])
    const length = Math.hypot(...ray)
    const d = ray.map((c) => c / length),
      C = cameraCenter(cam)
    // The part across the ray: (I − d dᵀ)(X − C) = 0.
    for (let i = 0; i < 3; i++) {
      const row = [0, 1, 2].map((j) => (i === j ? 1 : 0) - d[i] * d[j])
      rows.push(row)
      values.push(row[0] * C[0] + row[1] * C[1] + row[2] * C[2])
    }
  }
  return leastSquares(rows, values)
}

/** The point of the model that the views mark, the least squared reprojection error, or null. */
export function triangulate(views) {
  if (views.length < 2) return null
  const start = rayIntersection(views)
  if (!start) return null
  const { x, y, z } = refineGcpPoint(
    views.map(({ px, py, cam, lens }) => ({ px, py, cam: { R: cam.R, t: cam.t, K: lens } })),
    { x: start[0], y: start[1], z: start[2] },
  )
  return [x, y, z]
}

/** How far the photo shows the model point from the view's mark, pixels, or null behind it. */
export function reprojectionPx({ camera, lens, u, v }, X) {
  const p = photoPixel(lens, toCamera(camera, X))
  return p && Math.hypot(p[0] - u, p[1] - v)
}

// The residual of each mark against the point of all marks, and against the point of the
// others: the second shows a wrong mark at its full size, which it drags less the fewer
// the marks.
function markResiduals(views, X) {
  return views.map((view, i) => {
    const others = triangulate(views.filter((_, k) => k !== i))
    return { photo: view.name, px: reprojectionPx(view, X), leftOutPx: others && reprojectionPx(view, others) }
  })
}

/**
 * @param {object} input
 *   cameras: Map stem → camera of a run.
 *   estimate: {toGeodetic(modelPoint)} of the run's frame, or {reason}.
 *   points: [{label, lat, lon, h}], ellipsoidal heights.
 *   marks: {label: {photo stem: [x, y, …]}}, pixel edges.
 */
export function scoreCheckpoints({ cameras, estimate, points, marks }) {
  if (!estimate?.toGeodetic) throw new Error(estimate?.reason ?? 'the run has no frame')
  const whole = points.filter((p) => [p.lat, p.lon, p.h].every(Number.isFinite))
  if (whole.length < points.length) throw new Error('a surveyed point has a number missing')
  const mean = (values) => values.reduce((s, v) => s + v, 0) / values.length
  const enu = enuFrame({
    lat: mean(points.map((p) => p.lat)),
    lon: mean(points.map((p) => p.lon)),
    h: mean(points.map((p) => p.h)),
  })

  const rows = [],
    skipped = [],
    photos = new Set()
  let allResiduals = []
  for (const point of points) {
    const marked = Object.entries(marks[point.label] ?? {})
    const views = []
    for (const [photo, mark] of byStem(marked, `the marks of ${point.label}`)) {
      if (cameras.has(photo)) views.push(viewOf(cameras.get(photo), photo, mark))
    }
    const X = views.length >= MIN_MARKS ? triangulate(views) : null
    if (!X) {
      const reason = !marked.length
        ? 'no marks'
        : views.length < MIN_MARKS
          ? `${views.length} of ${marked.length} marks are in registered photos (${MIN_MARKS} needed)`
          : 'the rays of its marks do not meet'
      skipped.push({ label: point.label, reason })
      continue
    }
    const residuals = markResiduals(views, X)
    if (residuals.some((r) => r.px == null || r.leftOutPx == null))
      throw new Error(`point ${point.label}: a mark's camera does not see the triangulated point`)
    const at = enu.fromGeodetic(estimate.toGeodetic(X)),
      truth = enu.fromGeodetic(point)
    const [dE, dN, dU] = at.map((v, i) => v - truth[i])
    const worst = residuals.reduce((a, b) => (b.leftOutPx > a.leftOutPx ? b : a))
    for (const v of views) photos.add(v.name)
    allResiduals = allResiduals.concat(residuals)
    rows.push({
      label: point.label,
      marks: views.length,
      dE,
      dN,
      dU,
      maxReprojPx: Math.max(...residuals.map((r) => r.px)),
      worstMark: { photo: worst.photo, leftOutPx: worst.leftOutPx },
      truth,
      at,
    })
  }
  if (rows.length < 3) throw new Error(`only ${rows.length} of ${points.length} points can be triangulated (3 needed)`)

  const residuals = rows.map((r) => [r.dE, r.dN, r.dU])
  const fit = domeOf(
    rows.map((r) => r.truth),
    residuals,
    'points',
  )
  // Scale and rotation of the run against the survey: reported, never applied.
  const sim = fitSimilarity(rows.map((r) => ({ src: r.truth, dst: r.at })))
  if (!sim) throw new Error('no similarity fits the points (are they on one line?)')
  const reproj = summary(allResiduals.map((r) => r.px))
  const worstPoint = rows.reduce((a, b) => (b.worstMark.leftOutPx > a.worstMark.leftOutPx ? b : a))
  return {
    points: { of: points.length, used: rows.length, skipped },
    error: {
      ...positionErrors(residuals),
      maxH: Math.max(...residuals.map((r) => Math.hypot(r[0], r[1]))),
      maxV: Math.max(...residuals.map((r) => Math.abs(r[2]))),
      meanE: mean(residuals.map((r) => r[0])),
      meanN: mean(residuals.map((r) => r[1])),
      meanHeight: mean(residuals.map((r) => r[2])),
    },
    bend: fit.available === false ? fit : { atEdgeM: fit.domeAtEdgeM, edgeRadiusM: fit.edgeRadiusM, rings: fit.rings },
    tilt: fit.available === false ? fit : { eastMPer100m: fit.slope[0] * 100, northMPer100m: fit.slope[1] * 100 },
    scalePct: (sim.scale - 1) * 100,
    rotationDeg: rotationAngle(sim.R, IDENTITY),
    marks: {
      used: allResiduals.length,
      photos: photos.size,
      reprojPx: { median: reproj.p50, p95: reproj.p95, max: Math.max(...rows.map((r) => r.maxReprojPx)) },
      worst: { point: worstPoint.label, ...worstPoint.worstMark },
    },
    rows: rows.map(({ truth, at, ...row }) => row),
  }
}

/** The surveyed points of a "label lat lon h" file. */
export const readPoints = async (path) =>
  (await loadReference({ gcps: path })).gcps.map(({ label, lat, lon, h }) => ({ label, lat, lon, h }))

runScorer(import.meta.url, {
  usage:
    'checkpoints.mjs (--run out.json [--stage recon] | --cameras cameras.json) ' +
    '--points points.txt --marks marks.json [--out x.json]',
  options: ['run', 'stage', 'cameras', 'points', 'marks'],
  async run(v) {
    if (!v.run === !v.cameras) throw new Error('give one of --run and --cameras')
    required(v, 'points', 'marks')
    const run = v.run ? await readRun(v.run, v.stage) : null
    const file = run ?? (await readCameras(v.cameras))
    return {
      against: 'survey',
      model: file.file ?? v.cameras,
      positionsInSolve: run?.positionsInSolve ?? null,
      georeference: run?.georef?.method ?? null,
      heights: heightDatums('ellipsoidal', run ? run.georef?.verticalDatum : 'ellipsoidal'),
      ...scoreCheckpoints({
        cameras: file.cameras,
        estimate: run ? runGeodetic(run) : camerasGeodetic(file),
        points: await readPoints(v.points),
        marks: await readJson(v.marks),
      }),
    }
  },
})
