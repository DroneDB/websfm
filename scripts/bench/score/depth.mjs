// The depth maps of a run against true depth (the synthetic survey) or a reference run's:
// the share of pixels within 1 % of it, and the coverage. A photo that the run has no map for
// counts as one with no depth estimated, and is listed. A pixel of a map is a pixel of its
// photo, so its true depth is read at the pixel of the raw photo that the run's lens sends
// it to, whatever pose the run gave the photo (and its rolling shutter, by the pixel's depth,
// or by the map's median where it has none). The run's depths are brought to the truth's
// units by the similarity between the two sets of camera centres.
//
// A depth is measured in its own camera, so a camera that is off can leave every depth
// right. With the truth's cameras and a run with a georeference, `pointError` therefore
// says where the points of the maps lie in the world: the distance from where the run puts
// a pixel (its camera, its georeference, its depth) to where that pixel of the photo is in
// truth, with no fit.
//
//   node scripts/bench/score/depth.mjs --maps <dir/index.json> --run <out.json>
//     (--truth <cameras.json> --truth-depth <dir> | --reference-maps <dir/index.json> --reference-run <out.json>)
//     [--tolerance 0.01] [--out x.json]

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fromFile } from 'geotiff'
import { fitSimilarity } from '../../../src/core/products/georef.js'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { depthAt, photoPixel, pointAt } from './lib/camera.mjs'
import { byStem, fileSha256, lensOf, modelToEnu, readCameras, readJson, readRun } from './lib/inputs.mjs'
import { createHistogram } from './lib/stats.mjs'

const NEEDED =
  'a depth export is needed: a folder with index.json {maps: [{name, file, width, height, K}]} and each file the ' +
  'depths as little-endian Float32 (the camera z in the units of the run, 0 where none)'

const float32 = async (path, count) => {
  const b = await readFile(path)
  if (b.length !== 4 * count) throw new Error(`${path} holds ${b.length / 4} values, not ${count}`)
  return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))
}

/** The maps of an export → Map stem → {width, height, K, load()}. */
export async function depthExport(path) {
  if (!existsSync(path)) throw new Error(`no depth export at ${path}: ${NEEDED}`)
  const index = await readJson(path)
  if (!index.maps?.length) throw new Error(`${path} lists no depth maps: ${NEEDED}`)
  const dir = dirname(resolve(path))
  return byStem(
    index.maps.map((m) => [m.name, { ...m, load: () => float32(join(dir, m.file), m.width * m.height) }]),
    path,
  )
}

/** The true depth files of a folder (.tif, .raw, .bin or .f32), by photo stem. */
export async function truthDepthFiles(dir) {
  const files = (await readdir(dir)).filter((f) => /\.(tiff?|raw|bin|f32)$/i.test(f))
  return byStem(
    files.map((f) => [f, join(dir, f)]),
    dir,
  )
}

// At the lens's size; a TIFF is a plain image, not a map: its one band is read whole.
async function truthDepth(path, lens) {
  if (!/\.tiff?$/i.test(path)) return float32(path, lens.width * lens.height)
  const image = await (await fromFile(path)).getImage()
  if (image.getWidth() !== lens.width || image.getHeight() !== lens.height)
    throw new Error(`${path} is not ${lens.width} × ${lens.height}`)
  return (await image.readRasters())[0]
}

/**
 * One map: `map` {width, height, K, depth}; `lens` the run's raw photo camera; `truth`
 * {width, height, depth, pixel(xn, yn, lens, z, scale) → [u, v]}; `scale` truth units per run unit.
 */
export function compareDepth(map, lens, truth, scale, tolerance = 0.01) {
  let known = 0,
    estimated = 0,
    within = 0
  const depths = map.depth.filter((z) => z > 0)
  const middle = depths.length ? depths.sort()[depths.length >> 1] : null
  for (let v = 0; v < map.height; v++)
    for (let u = 0; u < map.width; u++) {
      const z = map.depth[v * map.width + u]
      const p = truth.pixel((u - map.K.cx) / map.K.fx, (v - map.K.cy) / map.K.fy, lens, z > 0 ? z : middle, scale)
      const x = Math.round(p[0]),
        y = Math.round(p[1])
      if (!(x >= 0 && y >= 0 && x < truth.width && y < truth.height)) continue
      const t = truth.depth[y * truth.width + x]
      if (!(t > 0)) continue
      known++
      if (!(z > 0)) continue
      estimated++
      if (Math.abs(z * scale - t) <= tolerance * t) within++
    }
  return { known, estimated, within }
}

/**
 * How far the run's points lie from the true ones, over every `stride`-th pixel both ways of
 * the maps: see the head of this file.
 *
 * @param truth  {cameras: Map stem → {R, C, lens}, map(stem) → {width, height, depth}}
 * @param place  the run's frame → the truth's (metres)
 */
export async function pointError({ maps, cameras, truth, place, stride = 2, thresholds = [0.05, 0.1] }) {
  const distances = createHistogram()
  const within = thresholds.map(() => 0)
  for (const [name, map] of [...maps].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const truly = truth.cameras.get(name)
    if (!truly) continue
    const run = cameras.get(name),
      lens = lensOf(run, name),
      plane = await truth.map(name),
      depth = await map.load()
    const { R, t } = run
    for (let v = 0; v < map.height; v += stride)
      for (let u = 0; u < map.width; u += stride) {
        const z = depth[v * map.width + u]
        if (!(z > 0)) continue
        const P = [((u - map.K.cx) / map.K.fx) * z, ((v - map.K.cy) / map.K.fy) * z, z]
        const [x, y] = rawPixel(P[0] / z, P[1] / z, lens, z)
        const zt = depthAt(plane.depth, plane.width, plane.height, x, y)
        if (!(zt > 0)) continue
        // Rᵀ·(P − t): the point in the run's frame.
        const q = [P[0] - t[0], P[1] - t[1], P[2] - t[2]]
        const there = place([0, 1, 2].map((i) => R[0][i] * q[0] + R[1][i] * q[1] + R[2][i] * q[2]))
        const c = pointAt(truly.lens, x, y, zt)
        const d = Math.hypot(
          ...[0, 1, 2].map(
            (i) => there[i] - truly.C[i] - truly.R[0][i] * c[0] - truly.R[1][i] * c[1] - truly.R[2][i] * c[2],
          ),
        )
        distances.add(d)
        thresholds.forEach((limit, k) => d <= limit && within[k]++)
      }
  }
  if (!distances.count) return { available: false, reason: 'no point of a map has a true depth' }
  return {
    points: distances.count,
    median: distances.quantile(0.5),
    p90: distances.quantile(0.9),
    withinPct: Object.fromEntries(thresholds.map((t, k) => [t, (100 * within[k]) / distances.count])),
  }
}

// Of nothing estimated, nothing is right: 0, so that the worst map does not stop the score.
const shares = ({ known, estimated, within }) => ({
  withinPct: estimated ? (100 * within) / estimated : 0,
  coveragePct: known ? (100 * estimated) / known : null,
  withinOfTruthPct: known ? (100 * within) / known : null,
})

/**
 * The raw photo pixel of a run's normalised pinhole point at depth z (any, null too, when the
 * shutter does not roll), through its own lens. NaN where the photo cannot show it.
 */
export const rawPixel = (xn, yn, lens, z = null) =>
  (z > 0 ? photoPixel(lens, [xn * z, yn * z, z]) : photoPixel({ ...lens, shutter: null }, [xn, yn, 1])) ?? [NaN, NaN]

/**
 * @param maps  Map stem → {width, height, K, load()}
 * @param cameras  Map stem → {C, lens, or K, dist and rs} of the run
 * @param truth  {cameras: Map stem → {C}, names: the stems it has a depth for,
 *   map(stem) → {width, height, depth, pixel}}
 */
export async function depthScore({ maps, cameras, truth, tolerance = 0.01 }) {
  const common = [...cameras.keys()].filter((n) => truth.cameras.has(n)).sort()
  const sim = fitSimilarity(common.map((n) => ({ src: cameras.get(n).C, dst: truth.cameras.get(n).C })))
  if (!sim) throw new Error(`only ${common.length} cameras match the truth by name: no scale between the two`)
  const total = { known: 0, estimated: 0, within: 0 },
    perMap = {}
  const names = [...truth.names].sort()
  const lenses = new Map(
    [...maps.keys()].map((name) => {
      if (!cameras.has(name)) throw new Error(`the run has no camera for the depth map "${name}"`)
      return [name, lensOf(cameras.get(name), name)]
    }),
  )
  const [likeMap] = maps.values(),
    [likeLens] = lenses.values()
  const missing = names.filter((n) => !maps.has(n))
  for (const name of names) {
    // A photo with no map has the pixels that a map like the others would have, all empty.
    const map = maps.get(name) ?? { ...likeMap, load: async () => new Float32Array(likeMap.width * likeMap.height) }
    const counts = compareDepth(
      { ...map, depth: await map.load() },
      lenses.get(name) ?? likeLens,
      await truth.map(name),
      sim.scale,
      tolerance,
    )
    perMap[name] = shares(counts)
    for (const k of Object.keys(total)) total[k] += counts[k]
  }
  if (!total.known) throw new Error('no pixel has a true depth')
  return {
    photos: names.length,
    maps: names.length - missing.length,
    missing,
    // Maps that nothing can be said of.
    withoutTruth: [...maps.keys()].filter((n) => !names.includes(n)).sort(),
    tolerance,
    scale: sim.scale,
    // What compare.mjs reads. The limit is on withinOfTruthPct: a pixel left empty counts in it
    // as one that is wrong, so a map cannot gain by leaving out what is hard.
    shares: { coveragePct: shares(total).coveragePct },
    figures: ['withinOfTruthPct'],
    ...shares(total),
    perMap,
  }
}

runScorer(import.meta.url, {
  usage:
    'depth.mjs --maps dir/index.json --run out.json (--truth cameras.json --truth-depth dir | ' +
    '--reference-maps dir/index.json --reference-run out.json) [--tolerance 0.01] [--out x.json]',
  options: ['maps', 'run', 'truth', 'truth-depth', 'reference-maps', 'reference-run', 'tolerance'],
  async run(v) {
    required(v, 'maps', 'run')
    const synthetic = !!(v.truth && v['truth-depth'])
    if (synthetic === !!(v['reference-maps'] && v['reference-run']))
      throw new Error('give --truth with --truth-depth, or --reference-maps with --reference-run')
    const maps = await depthExport(v.maps)
    const run = await readRun(v.run)
    // The depths scored against, as they are read, in the order of their names.
    const digest = createHash('sha256')
    const seen = (name, depth) => {
      digest.update(name).update(new Uint8Array(depth.buffer, depth.byteOffset, depth.byteLength))
      return depth
    }
    let truth
    if (synthetic) {
      const file = await readCameras(v.truth)
      const files = await truthDepthFiles(v['truth-depth'])
      truth = {
        cameras: file.cameras,
        names: files.keys(),
        async map(name) {
          return {
            width: file.lens.width,
            height: file.lens.height,
            depth: seen(name, await truthDepth(files.get(name), file.lens)),
            // The truth's maps are on the raw photo's pixels.
            pixel: rawPixel,
          }
        },
      }
    } else {
      const reference = await depthExport(v['reference-maps'])
      const refRun = await readRun(v['reference-run'])
      truth = {
        cameras: refRun.cameras,
        file: refRun.file,
        names: reference.keys(),
        async map(name) {
          const m = reference.get(name)
          const to = lensOf(refRun.cameras.get(name) ?? {}, name)
          return {
            width: m.width,
            height: m.height,
            depth: seen(name, await m.load()),
            // Through the raw photo, where the two runs' lenses meet.
            pixel: (xn, yn, lens, z, scale) => {
              const [u, w] = rawPixel(xn, yn, lens, z)
              const [x, y, depth] = pointAt(z > 0 ? to : { ...to, shutter: null }, u, w, z > 0 ? z * scale : 1)
              return [m.K.fx * (x / depth) + m.K.cx, m.K.fy * (y / depth) + m.K.cy]
            },
          }
        },
      }
    }
    const against = synthetic ? 'truth' : 'reference',
      tolerance = numberArg(v, 'tolerance', 0.01)
    const score = await depthScore({ maps, cameras: run.cameras, truth, tolerance })
    if (synthetic && run.georef) {
      const file = await readCameras(v.truth)
      score.pointError = await pointError({
        maps,
        cameras: run.cameras,
        truth: { cameras: file.cameras, map: truth.map },
        place: modelToEnu(run, file.origin).point,
      })
    }
    return {
      against,
      basis: {
        scorer: 'depth',
        against,
        camerasSha256: await fileSha256(synthetic ? v.truth : truth.file),
        depthSha256: digest.digest('hex'),
        tolerance,
      },
      ...score,
    }
  },
})
