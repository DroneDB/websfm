// Camera centres of a run against the truth (or RTK) positions.
//   fitted    after the best similarity: the error of the model's shape, with the dome
//             (the height error against the distance from the centre).
//   absolute  with no fit at all, when the run's frame is the truth's (a georeferenced
//             run, or a cameras file in ENU).
// With exact truth, also the rotation error of each camera.
//
// RTK or EXIF positions that the solve was held to say little about it, so a run that used
// positions, or cannot tell, is refused against them unless --allow-held is given.
//
//   node scripts/bench/score/positions.mjs (--run <out.json> [--stage recon] | --cameras <cameras.json>)
//     (--truth <cameras.json> | --reference <file> | --photos <dir>) [--allow-held] [--out x.json]

import { cameraPositionCheck, geodeticToEcef } from '../../../src/core/eval/positionCheck.js'
import { applySimilarity, fitSimilarity } from '../../../src/core/products/georef.js'
import { cameraCenter } from '../../../src/core/sfm/geometry.js'
import { quantileSorted } from '../../../src/core/stats.js'
import { runScorer } from './lib/cli.mjs'
import { enuFrame } from './lib/frames.mjs'
import { leastSquares, mul3, nearestRotation, rotationAngle, transpose3 } from './lib/geometry.mjs'
import {
  camerasGeodetic,
  exifPositions,
  heightDatums,
  readCameras,
  readRun,
  referencePositions,
  runGeodetic,
  wholePoses,
} from './lib/inputs.mjs'
import { summary } from './lib/stats.mjs'

const RINGS = 4

/** RMS, median and 95 % horizontal and vertical errors of residuals [east, north, up]. */
export function positionErrors(residuals) {
  const h = residuals.map((r) => Math.hypot(r[0], r[1])),
    v = residuals.map((r) => Math.abs(r[2]))
  const rms = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length)
  const H = summary(h),
    V = summary(v)
  return {
    rmsH: rms(h),
    rmsV: rms(v),
    rms3d: Math.hypot(rms(h), rms(v)),
    medianH: H.p50,
    medianV: V.p50,
    p95H: H.p95,
    p95V: V.p95,
  }
}

/**
 * Height error against the distance from the centre of the positions: a plane (the tilt) and
 * a term in r², whose value at the 95 % radius is the dome (positive: the edges too high).
 * `what` names the positions in the rings and the reasons.
 */
export function domeOf(centres, residuals, what = 'cameras') {
  const cx = centres.reduce((s, p) => s + p[0], 0) / centres.length,
    cy = centres.reduce((s, p) => s + p[1], 0) / centres.length
  const local = centres.map((p, i) => ({ x: p[0] - cx, y: p[1] - cy, dv: residuals[i][2] }))
  const radius = local.map((p) => Math.hypot(p.x, p.y))
  const edge = quantileSorted(Float64Array.from(radius).sort(), 0.95)
  if (centres.length < 5 || !(edge > 0)) return { available: false, reason: `a dome needs 5 spread ${what}` }
  const coef = leastSquares(
    local.map((p) => [1, p.x / edge, p.y / edge, (p.x * p.x + p.y * p.y) / (edge * edge)]),
    local.map((p) => p.dv),
  )
  if (!coef) return { available: false, reason: `the ${what} cannot separate a dome from a tilt` }
  const order = radius.map((_, i) => i).sort((a, b) => radius[a] - radius[b])
  const rings = []
  for (let k = 0; k < RINGS; k++) {
    const ids = order.slice(Math.floor((k * order.length) / RINGS), Math.floor(((k + 1) * order.length) / RINGS))
    if (ids.length)
      rings.push({
        radiusM: radius[ids[ids.length - 1]],
        meanV: ids.reduce((s, i) => s + local[i].dv, 0) / ids.length,
        [what]: ids.length,
      })
  }
  return { domeAtEdgeM: coef[3], edgeRadiusM: edge, slope: [coef[1] / edge, coef[2] / edge], rings }
}

const angles = (list) => {
  const s = Float64Array.from(list).sort()
  return { median: quantileSorted(s, 0.5), p95: quantileSorted(s, 0.95), max: s[s.length - 1] }
}

/**
 * @param {object} input
 *   cameras: Map stem → {R, t} in the model's frame.
 *   truth: {origin, cameras: Map stem → {R, C}} in ENU, or {positions: Map stem → {lat, lon, alt}}.
 *   estimate: {toGeodetic(modelPoint)} for the error with no fit, or {reason}.
 *   The centre of a rolling-shutter camera is where it was in the middle of its readout, for
 *   the run as for the positions, so it is taken as it is.
 *   leverArm: the antenna in the camera frame, metres (the positions are the antenna's).
 */
export function scorePositions({ cameras, truth, estimate, leverArm = null }) {
  wholePoses(cameras)
  const reference = truth.positions ?? truth.cameras
  const both = [...cameras.keys()].filter((n) => reference.has(n)).sort()
  // A height that is not told would read as 0 in the sums below.
  const told = (n) => {
    const p = reference.get(n)
    return (truth.positions ? [p.lat, p.lon, p.alt] : [...p.C, ...(p.R?.flat() ?? [])]).every(Number.isFinite)
  }
  const names = both.filter(told)
  if (names.length < 3)
    throw new Error(
      `only ${names.length} of ${cameras.size} cameras match the truth's ${reference.size} by name with a whole ` +
        'position (3 needed)',
    )

  // The truth's ENU frame, and the similarity from the model into it.
  let sim, frame, truthAt
  if (truth.positions) {
    const pc = cameraPositionCheck(
      new Map(names.map((n) => [n, cameras.get(n)])),
      new Map(names.map((n) => [n, truth.positions.get(n)])),
      { leverArm },
    )
    if (!pc) throw new Error('no similarity fits these camera positions (are they on one line?)')
    sim = pc.sim
    frame = (g) => pc.toEnu(geodeticToEcef(g.lat, g.lon, g.h))
    truthAt = (n) => {
      const p = truth.positions.get(n)
      return frame({ lat: p.lat, lon: p.lon, h: p.alt })
    }
  } else {
    sim = fitSimilarity(names.map((n) => ({ src: cameraCenter(cameras.get(n)), dst: truth.cameras.get(n).C })))
    if (!sim) throw new Error('no similarity fits these camera positions (are they on one line?)')
    frame = enuFrame(truth.origin).fromGeodetic
    truthAt = (n) => truth.cameras.get(n).C
  }

  // Where the antenna of each camera lies in the model, in the model's units.
  const antenna = (n, metresPerUnit) => {
    const cam = cameras.get(n),
      C = cameraCenter(cam)
    if (!leverArm) return C
    const R = cam.R
    return [0, 1, 2].map(
      (i) => C[i] + (R[0][i] * leverArm[0] + R[1][i] * leverArm[1] + R[2][i] * leverArm[2]) / metresPerUnit,
    )
  }
  const centres = names.map(truthAt)
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  const fittedResiduals = names.map((n, i) => sub(applySimilarity(sim, antenna(n, sim.scale)), centres[i]))
  const withRotation = !!truth.cameras && names.every((n) => truth.cameras.get(n).R)
  const fitted = {
    scale: sim.scale,
    ...positionErrors(fittedResiduals),
    dome: domeOf(centres, fittedResiduals),
    rotationDeg: withRotation
      ? angles(names.map((n) => rotationAngle(mul3(cameras.get(n).R, transpose3(sim.R)), truth.cameras.get(n).R)))
      : { available: false, reason: 'the truth has no camera rotations' },
  }

  let absolute
  if (!estimate?.toGeodetic) absolute = { available: false, reason: estimate?.reason ?? 'the run has no frame' }
  else {
    const toTruth = (p) => frame(estimate.toGeodetic(p))
    const step = 1 / sim.scale // about a metre, in the model's units
    const residuals = [],
      rotations = []
    names.forEach((n, i) => {
      const C = antenna(n, sim.scale)
      residuals.push(sub(toTruth(C), centres[i]))
      if (!withRotation) return
      // How a step along each model axis moves in the truth's frame.
      const columns = [0, 1, 2].map((k) => {
        const at = (s) => toTruth(cameraCenter(cameras.get(n)).map((v, j) => v + (j === k ? s * step : 0)))
        return sub(at(1), at(-1))
      })
      const rot = nearestRotation(transpose3(columns))
      rotations.push(rotationAngle(mul3(cameras.get(n).R, transpose3(rot)), truth.cameras.get(n).R))
    })
    absolute = {
      ...positionErrors(residuals),
      bias: [0, 1, 2].map((k) => residuals.reduce((s, r) => s + r[k], 0) / residuals.length),
      rotationDeg: withRotation ? angles(rotations) : { available: false, reason: 'the truth has no camera rotations' },
    }
  }

  return {
    cameras: {
      run: cameras.size,
      truth: reference.size,
      matched: names.length,
      // Positions of the reference with a number missing.
      incomplete: both.filter((n) => !told(n)),
      notRegistered: [...reference.keys()].filter((n) => !cameras.has(n)).sort(),
    },
    fitted,
    absolute,
  }
}

/**
 * Whether the positions scored against had a part in the run: in the solve, or in the
 * georeference that `absolute` rests on. Throws for a solve held to them.
 */
export function independence(run, against, { allowHeld = false } = {}) {
  const inSolve = run?.positionsInSolve ?? null
  const held = inSolve == null ? null : inSolve !== 'none'
  const measured = against === 'reference'
  if (measured && held !== false && !allowHeld)
    throw new Error(
      held
        ? `the solve was held to positions (${inSolve}), so they cannot check it: run it without them ` +
            '(posePriors: false), or give --allow-held'
        : (run
            ? 'the run cannot tell whether positions took part in the solve (it did not make this model itself, or a later stage changed it)'
            : 'a cameras file does not say whether positions took part in its solve') +
            ': give --allow-held to score it all the same',
    )
  const fittedTo = run?.georef?.method ?? null
  return {
    positionsInSolve: inSolve,
    solveIndependent: !measured || (held == null ? null : !held),
    georeference: fittedTo,
    // A georeference fitted to the camera positions takes their common error with it.
    absoluteIndependent: !measured || (fittedTo == null || held == null ? null : !held && fittedTo === 'gcps'),
  }
}

runScorer(import.meta.url, {
  usage:
    'positions.mjs (--run out.json [--stage recon] | --cameras cameras.json) ' +
    '(--truth cameras.json | --reference file | --photos dir) [--allow-held] [--out x.json]',
  options: ['run', 'stage', 'cameras', 'truth', 'reference', 'photos', 'allow-held!'],
  async run(v) {
    if (!v.run === !v.cameras) throw new Error('give one of --run and --cameras')
    if ([v.truth, v.reference, v.photos].filter(Boolean).length !== 1)
      throw new Error('give one of --truth, --reference and --photos')
    const against = v.truth ? 'truth' : 'reference'
    const run = v.run ? await readRun(v.run, v.stage) : null
    const basis = independence(run, against, { allowHeld: v['allow-held'] })
    const file = run ?? (await readCameras(v.cameras))
    const truth = v.truth
      ? await readCameras(v.truth)
      : v.reference
        ? await referencePositions(v.reference)
        : await exifPositions(v.photos)
    return {
      against,
      model: file.file ?? v.cameras,
      ...basis,
      heights: heightDatums(truth.verticalDatum ?? 'ellipsoidal', run ? run.georef?.verticalDatum : 'ellipsoidal'),
      ...scorePositions({
        cameras: file.cameras,
        truth,
        estimate: run ? runGeodetic(run) : camerasGeodetic(file),
        leverArm: truth.leverArm,
      }),
    }
  },
})
