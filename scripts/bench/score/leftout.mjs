// Photos left out of a run, predicted by it: each is ortho-rectified on the run's DEM and
// compared with the run's orthophoto on the same cells.
//
// The photo's pose comes from a reference run that had every photo, brought into the run's
// frame by the similarity over the cameras both have, with the reference's lens. Nothing is
// refined before the score. `refined` is a diagnostic only: the shift left after the pose
// is fitted to the block matches themselves, so what a wrong pose explains can be told from
// what the products explain. Surfaces hidden from the left-out camera are not detected;
// their blocks correlate poorly and are counted as weak.
//
// Which photos to leave out (seeded; the variants never leave a photo out twice):
//   node scripts/bench/score/leftout.mjs --plan --photos <dir> [--share 0.05] [--variants 8] [--seed 1] --out plan.json
// The score of one run:
//   node scripts/bench/score/leftout.mjs (--run <out.json> | --cameras <cameras.json>)
//     (--reference-run <out.json> | --reference-cameras <cameras.json>) --photos <dir>
//     --dem <dem.tif> --ortho <ortho.tif> (--left-out a.jpg,b.jpg | --plan-file plan.json --variant v1)
//     [--block 64] [--search 16] [--blocks 100] [--seed 1] [--out x.json]

import { join } from 'node:path'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { applySimilarity, fitSimilarity } from '../../../src/core/products/georef.js'
import { distortPixel, undistortPixel } from '../../../src/core/sfm/distortion.js'
import { stem } from '../ref/ref-score.mjs'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { blockMargin, matchBlock, seededPick, shiftSummary } from './lib/blockShift.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { leastSquares } from './lib/geometry.mjs'
import { decodePhoto, photoNames } from './lib/image.mjs'
import { byStem, productFrame, readCameras, readJson, readRun } from './lib/inputs.mjs'
import { openGeoTiff, plane, resample, sampleAt } from './lib/raster.mjs'
import { summary } from './lib/stats.mjs'

const hash = (text) => [...text].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0, 0x811c9dc5)

/** The variants: disjoint seeded sets of round(share × n) photos (at least one). */
export function planLeftOut(names, { share = 0.05, variants = 8, seed = 1 } = {}) {
  const size = Math.max(1, Math.round(share * names.length))
  if (size * variants > names.length)
    throw new Error(`${variants} variants of ${size} need ${size * variants} photos, there are ${names.length}`)
  const rand = seededRandom(seed)
  const order = [...names].sort()
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[order[i], order[j]] = [order[j], order[i]]
  }
  return {
    seed,
    share,
    variants: Array.from({ length: variants }, (_, k) => ({
      name: `v${k + 1}`,
      exclude: order.slice(k * size, (k + 1) * size).sort(),
    })),
  }
}

// The reference camera in the run's frame: a point of the CRS of the products to its pixel.
function cameraOfReference(camera, sim, frame) {
  const lens = camera.lens
  // The lens polynomial folds back far outside the frame: no point past the corners.
  let reach = 0
  for (const u of [0, lens.width / 2, lens.width - 1])
    for (const v of [0, lens.height / 2, lens.height - 1]) {
      const p = undistortPixel(u, v, lens, lens)
      reach = Math.max(reach, Math.hypot((p.x - lens.cx) / lens.fx, (p.y - lens.cy) / lens.fy))
    }
  const inCamera = (crsPoint) => {
    const p = frame.toModel(crsPoint)
    const d = [0, 1, 2].map((i) => (p[i] - sim.t[i]) / sim.scale)
    const r = [0, 1, 2].map((i) => sim.R[0][i] * d[0] + sim.R[1][i] * d[1] + sim.R[2][i] * d[2])
    return [0, 1, 2].map((i) => camera.R[i][0] * r[0] + camera.R[i][1] * r[1] + camera.R[i][2] * r[2] + camera.t[i])
  }
  const pixel = ([x, y, z]) => {
    if (!(z > 0) || Math.hypot(x, y) > 1.05 * reach * z) return null
    const q = distortPixel(lens.fx * (x / z) + lens.cx, lens.fy * (y / z) + lens.cy, lens, lens)
    return [q.x, q.y]
  }
  return { inCamera, pixel, project: (p) => pixel(inCamera(p)) }
}

const inFrame = (p, photo) => p && p[0] >= 0 && p[1] >= 0 && p[0] <= photo.width - 1 && p[1] <= photo.height - 1

// Rodrigues: the rotation of the vector w.
function rotation(w) {
  const a = Math.hypot(...w)
  const [x, y, z] = a ? w.map((v) => v / a) : [0, 0, 0]
  const s = Math.sin(a),
    c = 1 - Math.cos(a)
  return [
    [1 - c * (y * y + z * z), c * x * y - s * z, c * x * z + s * y],
    [c * x * y + s * z, 1 - c * (x * x + z * z), c * y * z - s * x],
    [c * x * z - s * y, c * y * z + s * x, 1 - c * (x * x + y * y)],
  ]
}

// The pose that best explains the matches (Huber-weighted Gauss-Newton), as a small motion
// of the camera: what it leaves of each match, in cells.
function refinePose(camera, matches) {
  if (matches.length < 6) return { available: false, reason: 'a pose needs 6 blocks' }
  const points = matches.map((m) => camera.inCamera(m.ground))
  const moved = (p, q) => {
    const R = rotation(q.slice(0, 3))
    return camera.pixel([0, 1, 2].map((i) => R[i][0] * p[0] + R[i][1] * p[1] + R[i][2] * p[2] + q[3 + i]))
  }
  const depth = summary(points.map((p) => p[2])).p50
  const steps = [1e-6, 1e-6, 1e-6, 1e-6 * depth, 1e-6 * depth, 1e-6 * depth]
  let q = [0, 0, 0, 0, 0, 0]
  for (let it = 0; it < 15; it++) {
    const rows = [],
      values = []
    for (let k = 0; k < matches.length; k++) {
      const at = moved(points[k], q)
      if (!at) return { available: false, reason: 'the fit left the frame of the camera' }
      const e = [matches[k].seen[0] - at[0], matches[k].seen[1] - at[1]]
      const weight = Math.sqrt(Math.min(1, 1 / Math.max(1e-12, Math.hypot(...e))))
      const J = steps.map((h, i) => {
        const near = moved(
          points[k],
          q.map((v, j) => (j === i ? v + h : v)),
        )
        return near ? [(near[0] - at[0]) / h, (near[1] - at[1]) / h] : [0, 0]
      })
      for (let a = 0; a < 2; a++) {
        rows.push(J.map((d) => d[a] * weight))
        values.push(e[a] * weight)
      }
    }
    const step = leastSquares(rows, values)
    if (!step) return { available: false, reason: 'the matches do not fix a pose' }
    q = q.map((v, i) => v + step[i])
    if (step.every((s, i) => Math.abs(s) < steps[i])) break
  }
  const left = matches.map((m, k) => {
    const at = moved(points[k], q)
    // Pixels back to cells through how the pixel moves with one cell east and south.
    const [a, c] = [m.east[0] - m.at[0], m.east[1] - m.at[1]],
      [b, d] = [m.south[0] - m.at[0], m.south[1] - m.at[1]]
    const det = a * d - b * c,
      ex = m.seen[0] - at[0],
      ey = m.seen[1] - at[1]
    return Math.hypot((d * ex - b * ey) / det, (a * ey - c * ex) / det)
  })
  const { p50, p95 } = summary(left)
  return { p50, p95, rotationDeg: (Math.hypot(...q.slice(0, 3)) * 180) / Math.PI }
}

function gainOffset(pairs) {
  const out = [0, 1, 2].map((band) => {
    const fit = leastSquares(
      pairs.map((p) => [p[band], 1]),
      pairs.map((p) => p[3 + band]),
    )
    return fit ?? [0, pairs.reduce((s, p) => s + p[3 + band], 0) / pairs.length]
  })
  return { gain: out.map((f) => f[0]), offset: out.map((f) => f[1]) }
}

async function scorePhoto({ photo, camera, grid, lattice, dem, ortho, size, search, blocks, seed }) {
  const margin = blockMargin(search),
    m = size + 2 * margin
  const planes = [0, 1, 2].map((b) => {
    const out = new Float32Array(photo.width * photo.height)
    for (let i = 0; i < out.length; i++) out[i] = photo.data[3 * i + b]
    return out
  })
  const centre = (col, row) => [grid.x0 + (col + 0.5) * grid.dx, grid.y0 - (row + 0.5) * grid.dy]
  const seen = lattice.filter(({ col, row, z }) =>
    [-margin, size + margin].every((i) =>
      [-margin, size + margin].every((j) => inFrame(camera.project([...centre(col + i, row + j), z]), photo)),
    ),
  )
  const rejected = { noData: 0, flat: 0, weak: 0, atLimit: 0, diverged: 0 }
  const shifts = [],
    matches = [],
    colours = []
  const picked = seededPick(seen, blocks, seed)
  for (const { col, row } of picked) {
    const window = await ortho.read(col, row, size, size)
    const reference = plane(window)
    if (reference.some(Number.isNaN)) {
      rejected.noData++
      continue
    }
    const heights = await resample(dem, grid, col - margin, row - margin, m, m, { channel: 0, kind: 'bilinear' })
    const predicted = [0, 1, 2].map(() => new Float32Array(m * m).fill(NaN))
    const luma = new Float32Array(m * m).fill(NaN)
    for (let j = 0; j < m; j++)
      for (let i = 0; i < m; i++) {
        const k = j * m + i
        if (Number.isNaN(heights[k])) continue
        const p = camera.project([...centre(col - margin + i, row - margin + j), heights[k]])
        if (!inFrame(p, photo)) continue
        for (let b = 0; b < 3; b++)
          predicted[b][k] = sampleAt(planes[b], photo.width, photo.height, p[0], p[1], 'cubic')
        luma[k] = 0.299 * predicted[0][k] + 0.587 * predicted[1][k] + 0.114 * predicted[2][k]
      }
    const d = matchBlock(reference, luma, size, search, { minStd: 3 })
    if (d.why) {
      rejected[d.why]++
      continue
    }
    shifts.push(d)
    // The prediction as it is, with no shift taken out, against the orthophoto.
    for (let j = 0; j < size; j++)
      for (let i = 0; i < size; i++) {
        const k = (j + margin) * m + i + margin,
          o = j * size + i
        colours.push([...predicted.map((p) => p[k]), ...[0, 1, 2].map((b) => window.data[b % window.data.length][o])])
      }
    // For the diagnostic: the ground at the block's middle and where the photo shows it.
    const mid = (size >> 1) + margin
    const [E, N] = centre(col - margin + mid, row - margin + mid)
    const z = heights[mid * m + mid]
    const at = camera.project([E, N, z])
    const seenAt = camera.project([E + d.dx * grid.dx, N - d.dy * grid.dy, z])
    const east = camera.project([E + grid.dx, N, z]),
      south = camera.project([E, N - grid.dy, z])
    if (at && seenAt && east && south) matches.push({ ground: [E, N, z], at, seen: seenAt, east, south })
  }
  const counts = { inPhoto: seen.length, sampled: picked.length, used: shifts.length, rejected }
  if (shifts.length < 3)
    return { score: { blocks: counts, available: false, reason: 'fewer than 3 blocks of the photo can be matched' } }
  const { gain, offset } = gainOffset(colours)
  const difference = colours.map(
    (p) => [0, 1, 2].reduce((s, b) => s + Math.abs(p[3 + b] - gain[b] * p[b] - offset[b]), 0) / 3,
  )
  return {
    score: {
      blocks: counts,
      shift: shiftSummary(shifts),
      colour: { ...summary(difference), gain, offset },
      refined: refinePose(camera, matches),
    },
    shifts,
    difference,
  }
}

/**
 * @param {object} input
 *   run: {cameras: Map stem → {C}, frame: {crs, toCrs, toModel}}
 *   reference: {cameras: Map stem → {R, t, C, lens}}
 *   leftOut: stems; dem, ortho: rasters in frame.crs; loadPhoto(stem) → {width, height, data}
 */
export async function leftOutScore({
  run,
  reference,
  leftOut,
  dem,
  ortho,
  loadPhoto,
  size = 64,
  search = 16,
  blocks = 100,
  seed = 1,
  allowUsed = false,
}) {
  if (!leftOut.length) throw new Error('no photo is left out')
  for (const raster of [dem, ortho])
    if (raster.crs && run.frame.crs && raster.crs !== run.frame.crs)
      throw new Error(`a product is in ${raster.crs}, the run's frame in ${run.frame.crs}`)
  for (const name of leftOut) {
    if (!reference.cameras.has(name)) throw new Error(`the reference has no camera for "${name}"`)
    if (!reference.cameras.get(name).lens) throw new Error('the reference has no lens per camera')
    if (!allowUsed && run.cameras.has(name)) throw new Error(`"${name}" is in the run's model: it was not left out`)
  }
  const common = [...run.cameras.keys()].filter((n) => reference.cameras.has(n) && !leftOut.includes(n)).sort()
  const sim = fitSimilarity(common.map((n) => ({ src: reference.cameras.get(n).C, dst: run.cameras.get(n).C })))
  if (!sim) throw new Error(`the run and the reference share only ${common.length} cameras: no similarity (3 needed)`)
  const fit = summary(
    common.map((n) =>
      Math.hypot(...applySimilarity(sim, reference.cameras.get(n).C).map((v, i) => v - run.cameras.get(n).C[i])),
    ),
  )

  // The blocks of the orthophoto, at the same places of the CRS for every run of one cell
  // size, each with the height under its middle.
  const step = [size * ortho.dx, size * ortho.dy]
  const first = [
    Math.round((Math.ceil(ortho.x0 / step[0]) * step[0] - ortho.x0) / ortho.dx),
    Math.round((ortho.y0 - Math.floor(ortho.y0 / step[1]) * step[1]) / ortho.dy),
  ]
  const lattice = []
  for (let row = first[1]; row + size <= ortho.height; row += size)
    for (let col = first[0]; col + size <= ortho.width; col += size) {
      const [z] = await resample(dem, ortho, col + (size >> 1), row + (size >> 1), 1, 1, {
        channel: 0,
        kind: 'bilinear',
      })
      if (!Number.isNaN(z)) lattice.push({ col, row, z })
    }
  if (!lattice.length) throw new Error('the DEM and the orthophoto do not overlap')

  const photos = [],
    shifts = [],
    differences = []
  for (const name of [...leftOut].sort()) {
    const out = await scorePhoto({
      photo: await loadPhoto(name),
      camera: cameraOfReference(reference.cameras.get(name), sim, run.frame),
      grid: ortho,
      lattice,
      dem,
      ortho,
      size,
      search,
      blocks,
      seed: (seed ^ hash(name)) >>> 0,
    })
    photos.push({ name, ...out.score })
    for (const s of out.shifts ?? []) shifts.push(s)
    for (const d of out.difference ?? []) differences.push(d)
  }
  if (!shifts.length) throw new Error('no left-out photo can be scored: ' + JSON.stringify(photos.map((p) => p.blocks)))
  return {
    cellSize: [ortho.dx, ortho.dy],
    commonCameras: common.length,
    alignment: { scale: sim.scale, medianRunUnits: fit.p50 },
    photosScored: photos.filter((p) => p.shift).length,
    blocks: shifts.length,
    shift: shiftSummary(shifts),
    colour: summary(differences),
    photos,
  }
}

async function main(v) {
  required(v, 'photos')
  const files = await photoNames(v.photos)
  if (v.plan)
    return planLeftOut(files, {
      share: numberArg(v, 'share', 0.05),
      variants: numberArg(v, 'variants', 8),
      seed: numberArg(v, 'seed', 1),
    })
  required(v, 'dem', 'ortho')
  if (!v.run === !v.cameras) throw new Error('give one of --run and --cameras')
  if (!v['reference-run'] === !v['reference-cameras'])
    throw new Error('give one of --reference-run and --reference-cameras')
  let leftOut = v['left-out']?.split(',')
  if (v['plan-file']) {
    const variant = (await readJson(v['plan-file'])).variants?.find((x) => x.name === v.variant)
    if (!variant) throw new Error(`${v['plan-file']} has no variant "${v.variant}"`)
    leftOut = variant.exclude
  }
  if (!leftOut) throw new Error('give --left-out, or --plan-file with --variant')

  const dem = await openGeoTiff(v.dem),
    ortho = await openGeoTiff(v.ortho)
  let run
  if (v.run) {
    const r = await readRun(v.run)
    run = { cameras: r.cameras, frame: productFrame(r) }
  } else {
    const file = await readCameras(v.cameras)
    const crs = file.crs
    if (!crs) throw new Error(`${v.cameras} names no CRS`)
    const enu = enuFrame(file.origin)
    run = {
      cameras: file.cameras,
      frame: { crs, toCrs: between(enu, crsFrame(crs)), toModel: between(crsFrame(crs), enu) },
    }
  }
  const reference = v['reference-run'] ? await readRun(v['reference-run']) : await readCameras(v['reference-cameras'])
  const byName = byStem(
    files.map((f) => [f, f]),
    v.photos,
  )
  return leftOutScore({
    run,
    reference,
    leftOut: leftOut.map((n) => stem(n)),
    dem,
    ortho,
    async loadPhoto(name) {
      if (!byName.has(name)) throw new Error(`${v.photos} has no photo "${name}"`)
      const photo = await decodePhoto(join(v.photos, byName.get(name)))
      const lens = reference.cameras.get(name).lens
      if (photo.width !== lens.width || photo.height !== lens.height)
        throw new Error(
          `${byName.get(name)} is ${photo.width} × ${photo.height}, its lens ${lens.width} × ${lens.height}`,
        )
      return photo
    },
    size: numberArg(v, 'block', 64),
    search: numberArg(v, 'search', 16),
    blocks: numberArg(v, 'blocks', 100),
    seed: numberArg(v, 'seed', 1),
    allowUsed: !!v['allow-used'],
  })
}

runScorer(import.meta.url, {
  usage:
    'leftout.mjs --plan --photos dir | (--run out.json | --cameras c.json) (--reference-run out.json | ' +
    '--reference-cameras c.json) --photos dir --dem dem.tif --ortho ortho.tif (--left-out names | --plan-file p.json ' +
    '--variant v1) [--allow-used] [--out x.json]',
  options: [
    'plan!',
    'photos',
    'share',
    'variants',
    'seed',
    'run',
    'cameras',
    'reference-run',
    'reference-cameras',
    'dem',
    'ortho',
    'left-out',
    'plan-file',
    'variant',
    'block',
    'search',
    'blocks',
    'allow-used!',
  ],
  run: main,
})
