// A dense cloud against the true surface:
//   accuracy  the distance of its points to the surface, positive above it: its median (the
//             bias) and the NMAD about that median; and with no sign: median, mean and p95;
//   coverage  the share of the surface (points spread evenly over its area) that has a
//             cloud point within each threshold. Refused for a cloud exported with a point
//             limit (every n-th point): its gaps are the export's, not the run's.
// Both inside an area that does not depend on the run, so two runs share one denominator:
// the outline of the truth's camera positions (`--crop cameras`), or the whole surface
// (`--crop truth`). Points beyond the surface's own outline are not measured. The
// distances are taken in the projected CRS of the truth.
//
//   node scripts/bench/score/dense.mjs (--truth <mesh> | --reference <mesh>) --origin <cameras.json>
//     --cloud <x.dense.project.bin | x.dense.bin> --run <out.json> [--width 3]
//     [--truth-crs EPSG:…] [--truth-offset E,N,H] [--crop cameras|truth] [--thresholds 0.05,0.1,0.25]
//     [--samples 500000] [--seed 1] [--out x.json]

import { open } from 'node:fs/promises'
import { basename } from 'node:path'
import { cloudToMeshDistance } from '../../../src/core/products/cloudDistance.js'
import { buildKnnIndex, nearestNeighbors } from '../../../src/core/products/knn.js'
import { sampleMesh } from '../../../src/core/products/meshSample.js'
import { againstArg, listArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { fileSha256, heightDatums, productFrame, readCameras, readRun } from './lib/inputs.mjs'
import { cropPoints, facingUp, inside, mapVertices, outline } from './lib/mesh.mjs'
import { NMAD, summary } from './lib/stats.mjs'
import { distanceSummary, loadMesh, offsetArg } from './mesh-distance.mjs'

const THRESHOLDS = [0.05, 0.1, 0.25]

/**
 * `cloud` (packed xyz) and `truth` (mesh) in one metric frame; `area` an outline
 * [[x, y], …] to score inside, or null for the whole surface. `exported`: every how many
 * points of the run's cloud `cloud` holds one, and how many the run's has (null: not known).
 */
export function denseScore(
  cloud,
  surface,
  {
    thresholds = THRESHOLDS,
    samples = 500_000,
    seed = 1,
    area = null,
    exported = { stride: 1, totalPoints: null },
  } = {},
) {
  const truth = facingUp(surface)
  const count = cloud.length / 3
  if (!count) throw new Error('the cloud holds no points')
  const hulls = [outline(truth.pos), ...(area ? [area] : [])]

  // Every stride-th point is measured: the same ones on every run.
  const stride = Math.max(1, Math.ceil(count / samples))
  const some = new Float64Array(3 * Math.ceil(count / stride))
  for (let i = 0, k = 0; i < count; i += stride, k += 3) some.set([cloud[3 * i], cloud[3 * i + 1], cloud[3 * i + 2]], k)
  const kept = cropPoints(some, hulls)
  if (!kept.length) throw new Error('no point of the cloud lies in the scored area of the surface')
  const { distance } = cloudToMeshDistance({ pos: kept }, truth)
  const bias = summary(distance).p50

  const coverage = () => {
    const points = cropPoints(sampleMesh(truth, { count: samples, seed }).pos, hulls)
    if (!points.length) throw new Error('no part of the surface lies in the scored area')
    const index = buildKnnIndex({ count, pos: cloud })
    const { dist } = nearestNeighbors(index, { pos: points }, { maxDist: Math.max(...thresholds) })
    // Nothing within reach counts as beyond every threshold.
    return distanceSummary(
      Array.from(dist, (d) => (Number.isNaN(d) ? Number.MAX_VALUE : d)),
      thresholds,
    ).withinPct
  }

  let outside = 0
  for (let i = 0; i < some.length; i += 3) if (!hulls.every((h) => inside(h, some[i], some[i + 1]))) outside++
  const outsideCropPct = (100 * outside) / (some.length / 3)
  const coveragePct =
    exported.stride === 1
      ? coverage()
      : {
          available: false,
          reason:
            exported.stride > 1
              ? `the cloud holds every ${exported.stride}-th point of the run's: export it with exportCloudsProject: "all"`
              : 'whether the cloud holds every point of the run is not known: give --run',
        }
  return {
    // What compare.mjs reads: how much of the surface has points, by the widest threshold,
    // which the accuracy moves least, and how much of the cloud lies in the scored area.
    shares: { coveragePct: coveragePct[Math.max(...thresholds)] ?? null, insidePct: 100 - outsideCropPct },
    figures: ['bias', 'nmad', 'unsigned.p95'],
    points: exported.totalPoints ?? count,
    exportedPoints: count,
    exportStride: exported.stride,
    measured: kept.length / 3,
    outsideCropPct,
    bias,
    nmad: NMAD * summary(distance.map((d) => Math.abs(d - bias))).p50,
    unsigned: distanceSummary(distance.map(Math.abs), thresholds),
    coveragePct,
  }
}

/** Packed little-endian values of a file, `width` a point, through `convert` to xyz. */
export async function readCloud(path, Type, width, convert) {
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

/**
 * What a bench result says of the file a cloud was exported to: `stride` (every n-th point)
 * and `totalPoints` of the run's cloud, null where it says nothing. `count`: the file's points.
 */
export function cloudExport(result, file, count) {
  const entry = Object.values(result?.stages ?? {}).find((s) => s?.file && basename(s.file) === basename(file))
  if (!entry) return { stride: null, totalPoints: null }
  if (entry.points !== count)
    throw new Error(`${file} holds ${count} points, its run wrote ${entry.points}: another run?`)
  // exportDense writes every point and says no stride; exportCloudsProject says both.
  return { stride: entry.stride ?? 1, totalPoints: entry.totalPoints ?? entry.points }
}

runScorer(import.meta.url, {
  usage:
    'dense.mjs (--truth mesh | --reference mesh) --origin cameras.json --cloud (x.dense.project.bin | x.dense.bin) ' +
    '--run out.json [--width 3] [--truth-crs EPSG:…] [--truth-offset E,N,H] [--crop cameras|truth] [--out x.json]',
  options: [
    'truth',
    'reference',
    'origin',
    'cloud',
    'width',
    'run',
    'truth-crs',
    'truth-offset',
    'crop',
    'thresholds',
    'samples',
    'seed',
  ],
  async run(v) {
    required(v, 'origin', 'cloud')
    const { against, path } = againstArg(v)
    const doc = await readCameras(v.origin)
    // The truth mesh is in ENU unless it says its CRS; the cloud is in a projected CRS.
    const run = v.run ? await readRun(v.run) : null
    const frame = run?.georef ? productFrame(run) : null
    const crs = frame?.crs ?? doc.crs
    if (!crs) throw new Error('the cameras file names no CRS for the cloud')
    let truth = await loadMesh(path, { offset: offsetArg(v, 'truth-offset') })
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
      : await readCloud(v.cloud, Float64Array, numberArg(v, 'width', 3), about)
    const options = {
      thresholds: listArg(v, 'thresholds', THRESHOLDS),
      samples: numberArg(v, 'samples', 500_000),
      seed: numberArg(v, 'seed', 1),
    }
    return {
      against,
      basis: {
        scorer: 'dense',
        against,
        truthSha256: await fileSha256(path),
        originSha256: await fileSha256(v.origin),
        crs,
        truthCrs: v['truth-crs'] ?? null,
        truthOffset: offsetArg(v, 'truth-offset'),
        crop,
        ...options,
      },
      // The synthetic truth's heights are ellipsoidal; a reference does not say.
      heights: heightDatums(against === 'truth' ? 'ellipsoidal' : null, run?.georef?.verticalDatum),
      ...denseScore(cloud, truth, {
        ...options,
        area,
        exported: cloudExport(run?.result, v.cloud, cloud.length / 3),
      }),
    }
  },
})
