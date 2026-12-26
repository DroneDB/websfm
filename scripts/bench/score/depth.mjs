// The depth maps of a run against true depth (the synthetic survey) or a reference run's:
// the share of pixels within 1 % of it, and the coverage. A photo that the run has no map for
// counts as one with no depth estimated, and is listed. A pixel of a map is a pixel of its
// photo, so its true depth is read at the pixel of the raw photo that the run's lens sends
// it to, whatever pose the run gave the photo. The run's depths are brought to the truth's
// units by the similarity between the two sets of camera centres.
//
//   node scripts/bench/score/depth.mjs --maps <dir/index.json> --run <out.json>
//     (--truth <cameras.json> --truth-depth <dir> | --reference-maps <dir/index.json> --reference-run <out.json>)
//     [--tolerance 0.01] [--out x.json]

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fromFile } from 'geotiff'
import { fitSimilarity } from '../../../src/core/products/georef.js'
import { distortPixel, undistortPixel } from '../../../src/core/sfm/distortion.js'
import { numberArg, required, runScorer } from './lib/cli.mjs'
import { byStem, lensOf, readCameras, readJson, readRun } from './lib/inputs.mjs'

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
 * {width, height, depth, pixel(xn, yn) → [u, v]}; `scale` truth units per run unit.
 */
export function compareDepth(map, lens, truth, scale, tolerance = 0.01) {
  let known = 0,
    estimated = 0,
    within = 0
  for (let v = 0; v < map.height; v++)
    for (let u = 0; u < map.width; u++) {
      const [tu, tv] = truth.pixel((u - map.K.cx) / map.K.fx, (v - map.K.cy) / map.K.fy, lens)
      const x = Math.round(tu),
        y = Math.round(tv)
      if (x < 0 || y < 0 || x >= truth.width || y >= truth.height) continue
      const t = truth.depth[y * truth.width + x]
      if (!(t > 0)) continue
      known++
      const z = map.depth[v * map.width + u]
      if (!(z > 0)) continue
      estimated++
      if (Math.abs(z * scale - t) <= tolerance * t) within++
    }
  return { known, estimated, within }
}

// Of nothing estimated, nothing is right: 0, so that the worst map does not stop the score.
const shares = ({ known, estimated, within }) => ({
  withinPct: estimated ? (100 * within) / estimated : 0,
  coveragePct: known ? (100 * estimated) / known : null,
  withinOfTruthPct: known ? (100 * within) / known : null,
})

/** The raw photo pixel of a run's normalised pinhole point, through its own lens. */
export function rawPixel(xn, yn, lens) {
  const p = distortPixel(lens.fx * xn + lens.cx, lens.fy * yn + lens.cy, lens, lens)
  return [p.x, p.y]
}

/**
 * @param maps  Map stem → {width, height, K, load()}
 * @param cameras  Map stem → {C, lens or K and dist} of the run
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
            depth: await truthDepth(files.get(name), file.lens),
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
        names: reference.keys(),
        async map(name) {
          const m = reference.get(name)
          const to = lensOf(refRun.cameras.get(name) ?? {}, name)
          return {
            width: m.width,
            height: m.height,
            depth: await m.load(),
            // Through the raw photo, where the two runs' lenses meet.
            pixel: (xn, yn, lens) => {
              const [u, w] = rawPixel(xn, yn, lens)
              const p = undistortPixel(u, w, to, to)
              return [m.K.fx * ((p.x - to.cx) / to.fx) + m.K.cx, m.K.fy * ((p.y - to.cy) / to.fy) + m.K.cy]
            },
          }
        },
      }
    }
    return {
      against: synthetic ? 'truth' : 'reference',
      ...(await depthScore({ maps, cameras: run.cameras, truth, tolerance: numberArg(v, 'tolerance', 0.01) })),
    }
  },
})
