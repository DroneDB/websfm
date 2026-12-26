// A dense cloud against the true surface:
//   accuracy  the distance of its points to the surface: median, p95, and the NMAD about
//             the surface (1.4826 × the median distance);
//   coverage  the share of the surface (points spread evenly over its area) that has a
//             cloud point within each threshold.
// Both inside an area that does not depend on the run, so two runs share one denominator:
// the outline of the truth's camera positions (`--crop cameras`), or the whole surface
// (`--crop truth`). Points beyond the surface's own outline are not measured. The
// distances are taken in the projected CRS of the truth.
//
//   node scripts/bench/score/dense.mjs --truth <mesh> --origin <cameras.json>
//     (--cloud <x.dense.project.bin> [--stride 3] | --cloud <x.dense.bin> --run <out.json>)
//     [--truth-crs EPSG:…] [--truth-offset E,N,H] [--crop cameras|truth] [--thresholds 0.05,0.1,0.25]
//     [--samples 500000] [--seed 1] [--out x.json]

import { open } from 'node:fs/promises'
import { cloudToMeshDistance } from '../../../src/core/products/cloudDistance.js'
import { buildKnnIndex, nearestNeighbors } from '../../../src/core/products/knn.js'
import { sampleMesh } from '../../../src/core/products/meshSample.js'
import { listArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { productFrame, readCameras, readRun } from './lib/inputs.mjs'
import { cropPoints, inside, mapVertices, outline } from './lib/mesh.mjs'
import { NMAD } from './lib/stats.mjs'
import { distanceSummary, loadMesh, offsetArg } from './mesh-distance.mjs'

const THRESHOLDS = [0.05, 0.1, 0.25]

/**
 * `cloud` (packed xyz) and `truth` (mesh) in one metric frame; `area` an outline
 * [[x, y], …] to score inside, or null for the whole surface.
 */
export function denseScore(cloud, truth, { thresholds = THRESHOLDS, samples = 500_000, seed = 1, area = null } = {}) {
  const count = cloud.length / 3
  if (!count) throw new Error('the cloud holds no points')
  const hulls = [outline(truth.pos), ...(area ? [area] : [])]

  // Every stride-th point is measured: the same ones on every run.
  const stride = Math.max(1, Math.ceil(count / samples))
  const some = new Float64Array(3 * Math.ceil(count / stride))
  for (let i = 0, k = 0; i < count; i += stride, k += 3) some.set([cloud[3 * i], cloud[3 * i + 1], cloud[3 * i + 2]], k)
  const kept = cropPoints(some, hulls)
  if (!kept.length) throw new Error('no point of the cloud lies in the scored area of the surface')
  const { distance } = cloudToMeshDistance({ pos: kept }, truth, { signed: false })
  const accuracy = distanceSummary(distance, thresholds)

  const surface = cropPoints(sampleMesh(truth, { count: samples, seed }).pos, hulls)
  if (!surface.length) throw new Error('no part of the surface lies in the scored area')
  const index = buildKnnIndex({ count, pos: cloud })
  const reach = Math.max(...thresholds)
  const { dist } = nearestNeighbors(index, { pos: surface }, { maxDist: reach })
  // Nothing within reach counts as beyond every threshold.
  const covered = distanceSummary(
    Array.from(dist, (d) => (Number.isNaN(d) ? Number.MAX_VALUE : d)),
    thresholds,
  ).withinPct

  let outside = 0
  for (let i = 0; i < some.length; i += 3) if (!hulls.every((h) => inside(h, some[i], some[i + 1]))) outside++
  return {
    points: count,
    measured: kept.length / 3,
    outsideCropPct: (100 * outside) / (some.length / 3),
    nmad: NMAD * accuracy.median,
    ...accuracy,
    coveragePct: covered,
  }
}

/** Packed little-endian values of a file, `width` a point, through `convert` to xyz. */
async function readCloud(path, Type, width, convert) {
  const file = await open(path)
  const { size } = await file.stat()
  const record = width * Type.BYTES_PER_ELEMENT
  if (!size || size % record) throw new Error(`${path} is not a whole number of ${record}-byte points`)
  const count = size / record
  const out = new Float64Array(3 * count)
  const chunk = new Type((1 << 16) * width)
  const bytes = new Uint8Array(chunk.buffer)
  for (let i = 0; i < count;) {
    const n = Math.min(1 << 16, count - i)
    await file.read(bytes, 0, n * record, i * record)
    for (let k = 0; k < n; k++, i++)
      out.set(convert([chunk[k * width], chunk[k * width + 1], chunk[k * width + 2]]), 3 * i)
  }
  await file.close()
  return out
}

runScorer(import.meta.url, {
  usage:
    'dense.mjs --truth mesh --origin cameras.json (--cloud x.dense.project.bin [--stride 3] | ' +
    '--cloud x.dense.bin --run out.json) [--truth-crs EPSG:…] [--truth-offset E,N,H] [--crop cameras|truth] [--out x.json]',
  options: [
    'truth',
    'origin',
    'cloud',
    'stride',
    'run',
    'truth-crs',
    'truth-offset',
    'crop',
    'thresholds',
    'samples',
    'seed',
  ],
  async run(v) {
    required(v, 'truth', 'origin', 'cloud')
    const doc = await readCameras(v.origin)
    // The truth mesh is in ENU unless it says its CRS; the cloud is in a projected CRS.
    const run = v.run ? await readRun(v.run) : null
    const frame = run ? productFrame(run) : null
    const crs = frame?.crs ?? doc.crs
    if (!crs) throw new Error('the cameras file names no CRS for the cloud')
    let truth = await loadMesh(v.truth, { offset: offsetArg(v, 'truth-offset') })
    const toCrs = v['truth-crs']
      ? between(crsFrame(v['truth-crs']), crsFrame(crs))
      : between({ toGeodetic: enuFrame(doc.origin).toGeodetic }, crsFrame(crs))
    truth = mapVertices(truth, toCrs)
    const base = [truth.pos[0], truth.pos[1], 0]
    const about = (p) => [p[0] - base[0], p[1] - base[1], p[2]]
    truth = mapVertices(truth, about)
    const crop = v.crop ?? 'cameras'
    if (!['cameras', 'truth'].includes(crop)) throw new Error(`unknown crop "${crop}"`)
    let area = null
    if (crop === 'cameras') {
      const inCrs = between({ toGeodetic: enuFrame(doc.origin).toGeodetic }, crsFrame(crs))
      area = outline(Float64Array.from([...doc.cameras.values()].flatMap((c) => about(inCrs(c.C)))))
    }
    const sfm = v.cloud.endsWith('.dense.bin')
    if (sfm && !frame) throw new Error('a cloud in the SfM frame needs --run, a result with its georeference')
    const cloud = sfm
      ? await readCloud(v.cloud, Float32Array, 3, (p) => about(frame.toCrs(p)))
      : await readCloud(v.cloud, Float64Array, numberArg(v, 'stride', 3), about)
    return denseScore(cloud, truth, {
      thresholds: listArg(v, 'thresholds', THRESHOLDS),
      samples: numberArg(v, 'samples', 500_000),
      seed: numberArg(v, 'seed', 1),
      area,
    })
  },
})
