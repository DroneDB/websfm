// Distance between two meshes, both ways: points spread evenly over the area of one (seeded)
// to the exact nearest point of the other, inside an area that does not depend on the run:
// the outline of the truth (`--crop truth`), or of the truth's camera positions (`cameras`).
// `--crop common` takes the footprint the two share, which hides an edge that the run misses.
//   testToTruth  how far the run's surface lies from the true (or reference) one
//   truthToTest  how much of the true surface the run has: parts it misses are far
//
//   node scripts/bench/score/mesh-distance.mjs (--truth <mesh> | --reference <mesh>) --test <mesh>
//     [--test-run <out.json>] [--origin <cameras.json>] [--truth-crs EPSG:…] [--test-crs EPSG:…]
//     [--truth-offset E,N,H] [--test-offset E,N,H] [--crop truth|cameras|common|none]
//     [--samples 200000] [--seed 1] [--thresholds 0.05,0.1,0.25] [--out x.json]

import { cloudToMeshDistance } from '../../../src/core/products/cloudDistance.js'
import { sampleMesh } from '../../../src/core/products/meshSample.js'
import { quantileSorted } from '../../../src/core/stats.js'
import { againstArg, listArg, numberArg, required, runScorer } from './lib/cli.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { fileSha256, heightDatums, readCameras, readRun } from './lib/inputs.mjs'
import { cropPoints, mapVertices, outline, readMesh } from './lib/mesh.mjs'

const THRESHOLDS = [0.05, 0.1, 0.25]

/** mean, median, p95 and the share within each threshold of distances in metres. */
export function distanceSummary(distances, thresholds) {
  if (!distances.length) throw new Error('no distances to summarise')
  const sorted = Float64Array.from(distances).sort()
  let sum = 0
  for (const d of sorted) sum += d
  return {
    mean: sum / sorted.length,
    median: quantileSorted(sorted, 0.5),
    p95: quantileSorted(sorted, 0.95),
    withinPct: Object.fromEntries(
      thresholds.map((t) => {
        let lo = 0,
          hi = sorted.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (sorted[mid] <= t) lo = mid + 1
          else hi = mid
        }
        return [t, (100 * lo) / sorted.length]
      }),
    ),
  }
}

/**
 * Both meshes in one metric frame, in the same units. `crop`: 'truth', 'common', 'none', or an
 * outline [[x, y], …] seen from above.
 */
export function meshDistance(
  truth,
  test,
  { samples = 200_000, seed = 1, thresholds = THRESHOLDS, crop = 'truth' } = {},
) {
  if (!Array.isArray(crop) && !['truth', 'common', 'none'].includes(crop)) throw new Error(`unknown crop "${crop}"`)
  const hulls = Array.isArray(crop)
    ? [crop]
    : [...(crop === 'none' ? [] : [outline(truth.pos)]), ...(crop === 'common' ? [outline(test.pos)] : [])]
  const direction = (from, to) => {
    const points = sampleMesh(from, { count: samples, seed }).pos
    if (!points.length) throw new Error('a mesh has no area to sample')
    const kept = hulls.length ? cropPoints(points, hulls) : points
    if (!kept.length) throw new Error('a mesh has nothing inside the crop: no common footprint')
    const { distance } = cloudToMeshDistance({ pos: kept }, to, { signed: false })
    return {
      samples: kept.length / 3,
      outsideCropPct: 100 * (1 - kept.length / points.length),
      ...distanceSummary(distance, thresholds),
    }
  }
  const testToTruth = direction(test, truth),
    truthToTest = direction(truth, test)
  return {
    // What compare.mjs reads: how much of the truth the run has, by the widest threshold,
    // which the accuracy moves least, and how much of the run lies in the scored area.
    shares: {
      coveragePct: truthToTest.withinPct[Math.max(...thresholds)],
      insidePct: 100 - testToTruth.outsideCropPct,
    },
    figures: ['testToTruth.median', 'testToTruth.p95', 'truthToTest.p95'],
    testToTruth,
    truthToTest,
  }
}

/**
 * A mesh file in the scoring frame: its offset added, then from `crs` into the ENU frame
 * about `origin` when a CRS is given. Without one, it is taken as already in that frame.
 */
export async function loadMesh(path, { crs, offset, origin }) {
  let m = await readMesh(path)
  if (offset) m = mapVertices(m, (p) => p.map((v, i) => v + offset[i]))
  if (crs && origin) m = mapVertices(m, between(crsFrame(crs), { fromGeodetic: enuFrame(origin).fromGeodetic }))
  return m
}

export function offsetArg(values, name) {
  const v = listArg(values, name, null)
  if (v && v.length !== 3) throw new Error(`--${name} takes E,N,H`)
  return v
}

runScorer(import.meta.url, {
  usage:
    'mesh-distance.mjs (--truth mesh | --reference mesh) --test mesh [--test-run out.json] [--origin cameras.json] ' +
    '[--truth-crs EPSG:…] [--test-crs EPSG:…] [--truth-offset E,N,H] [--test-offset E,N,H] ' +
    '[--crop truth|cameras|common|none] [--samples n] [--thresholds m,…] [--out x.json]',
  options: [
    'truth',
    'reference',
    'test',
    'test-run',
    'origin',
    'truth-crs',
    'test-crs',
    'truth-offset',
    'test-offset',
    'crop',
    'samples',
    'seed',
    'thresholds',
  ],
  async run(v) {
    required(v, 'test')
    const { against, path } = againstArg(v)
    // A mesh in a CRS meets one in ENU through the declared origin; two in one CRS stay.
    const same = v['truth-crs'] === v['test-crs']
    if (!same && !v.origin) throw new Error('--origin is required to bring a mesh from its CRS into the ENU frame')
    const cameras = v.origin ? await readCameras(v.origin) : null
    const origin = same ? null : cameras.origin
    let crop = v.crop ?? 'truth'
    if (crop === 'cameras') {
      // The camera positions are in ENU, so the meshes must end up there too.
      if (!cameras || (same && v['truth-crs'])) throw new Error('--crop cameras needs --origin and the truth in ENU')
      crop = outline(Float64Array.from([...cameras.cameras.values()].flatMap((c) => c.C)))
    }
    const load = (file, side) =>
      loadMesh(file, { crs: v[`${side}-crs`], offset: offsetArg(v, `${side}-offset`), origin })
    const truth = await load(path, 'truth'),
      test = await load(v.test, 'test')
    const run = v['test-run'] ? await readRun(v['test-run']) : null
    const options = {
      samples: numberArg(v, 'samples', 200_000),
      seed: numberArg(v, 'seed', 1),
      thresholds: listArg(v, 'thresholds', THRESHOLDS),
    }
    return {
      against,
      basis: {
        scorer: 'mesh-distance',
        against,
        truthSha256: await fileSha256(path),
        originSha256: v.origin ? await fileSha256(v.origin) : null,
        truthCrs: v['truth-crs'] ?? null,
        truthOffset: offsetArg(v, 'truth-offset'),
        testCrs: v['test-crs'] ?? null,
        testOffset: offsetArg(v, 'test-offset'),
        crop: v.crop ?? 'truth',
        ...options,
      },
      // The synthetic truth's heights are ellipsoidal; a reference does not say.
      heights: heightDatums(against === 'truth' ? 'ellipsoidal' : null, run?.georef?.verticalDatum),
      ...meshDistance(truth, test, { ...options, crop }),
    }
  },
})
