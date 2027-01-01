// Score a product against a bench LiDAR reference. Two ways:
//
//   node scripts/bench/score/lidar-score.mjs --config <bench config.json>
//     [--cloud <x.las | x.dense.project.bin | x.dense.bin> --run <out.json> | --dem <x.dem.tif>
//     | --mesh <x.mesh.ply>] [--tolerances 0.05,0.1] [--samples 1000000] [--seed 1] [--step-cell 0.25] [--out x.json]
//
//     The surface scores (lib/lidarScore.mjs): classes from the scan alone, the product's
//     shift, rotation, scale and bend found, reported and taken out, accuracy, completeness,
//     F-score, points in the air, raised things that are lacking, wires, lamps and poles that it has, a DEM's heights
//     beside steps. With no product, only the scan is prepared. One product a call; compare.mjs compares two results.
//
//   node scripts/bench/score/lidar-score.mjs <cloud.las> <bench config.json> [maxPoints=1000000]
//
//     The bench's own check of a reconstruction's points on the flat cells (lidar.mjs
//     lidarCheckGrid: a fitted horizontal shift and height offset, then the tilt, the dome and
//     the scatter) for an outside cloud. The LAS file is read uncompressed (no LAZ) and strided
//     down to maxPoints. Prints one JSON line.
//
// The config's `reference.lidar` names the LiDAR: dir, crs, cell and flatRangeM for the flat
// cells; for the surface scores also `noiseClasses` (the point classes that are no surface,
// 7 and 18 without it), `surface` (the folder the prepared scan is stored in, else the shared
// cache) and `mask` (corners [E, N] of the outline to score inside, or a JSON file of them).
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { required, listArg, numberArg, runScorer } from './lib/cli.mjs'
import { heightDatums, readRun, productFrame } from './lib/inputs.mjs'
import { forEachLasBlock, scanHeader } from './lib/lasPoints.mjs'
import { STEPS } from './lib/lidarSteps.mjs'
import { openSurface } from './lib/lidarSurface.mjs'
import { cloudProduct, demProduct, meshProduct, scoreSurface, toleranceName, TOLERANCES } from './lib/lidarScore.mjs'
import { mapVertices, readMesh } from './lib/mesh.mjs'
import { openGeoTiff, plane } from './lib/raster.mjs'
import { cloudExport, readCloud } from './dense.mjs'
import { loadLidarGrid, lidarCheckGrid } from './lidar.mjs'

/** Every n-th point of an uncompressed LAS file as [x, y, z], at most about `most`. */
export async function lasPoints(path, most = Infinity) {
  const { count, isLaz } = await scanHeader(path)
  const stride = Math.max(1, Math.floor(count / most))
  if (isLaz && stride > 1) throw new Error('LAZ is not supported here: decompress it first (e.g. pdal translate)')
  const points = []
  let first = 0
  await forEachLasBlock(path, (dv, n, h) => {
    for (let i = (stride - (first % stride || stride)) % stride; i < n; i += stride) {
      const o = i * h.recordLength
      points.push([
        dv.getInt32(o, true) * h.scale[0] + h.offset[0],
        dv.getInt32(o + 4, true) * h.scale[1] + h.offset[1],
        dv.getInt32(o + 8, true) * h.scale[2] + h.offset[2],
      ])
    }
    first += n
  })
  return { points, count, stride }
}

// Every point of a LAS file, packed about `origin`.
async function lasCloud(path, origin) {
  const { count } = await scanHeader(path)
  const out = new Float32Array(3 * count)
  let k = 0
  await forEachLasBlock(path, (dv, n, h) => {
    for (let i = 0; i < n; i++) {
      const o = i * h.recordLength
      for (let a = 0; a < 3; a++, k++) out[k] = dv.getInt32(o + 4 * a, true) * h.scale[a] + (h.offset[a] - origin[a])
    }
  })
  return out
}

/** A whole DEM as demProduct reads it, about `origin`. */
export async function readDem(path, origin, crs = null) {
  const dem = await openGeoTiff(path)
  if (crs && dem.crs && dem.crs !== crs) throw new Error(`the DEM is in ${dem.crs} and the scan in ${crs}`)
  const { width, height, dx, dy } = dem
  const data = new Float32Array(width * height)
  for (let row = 0; row < height; row += 512) {
    const rows = Math.min(512, height - row)
    const strip = plane(await dem.read(0, row, width, rows), 0)
    for (let i = 0; i < strip.length; i++) data[row * width + i] = strip[i] - origin[2]
  }
  await dem.close()
  return demProduct({ data, width, height, dx, dy, x0: dem.x0 - origin[0], y0: dem.y0 - origin[1] })
}

async function loadProduct(v, surface, crs) {
  const { origin } = surface
  const about = (p) => [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]
  if (v.dem) return readDem(v.dem, origin, crs)
  if (v.mesh) return meshProduct(mapVertices(await readMesh(v.mesh), about), { seed: numberArg(v, 'seed', 1) })
  if (v.cloud.endsWith('.las') || v.cloud.endsWith('.laz')) return cloudProduct(await lasCloud(v.cloud, origin))
  required(v, 'run')
  const run = await readRun(v.run)
  const frame = productFrame(run)
  if (crs && frame.crs !== crs) throw new Error(`the run is in ${frame.crs} and the scan in ${crs}`)
  const sfm = v.cloud.endsWith('.dense.bin')
  const cloud = sfm
    ? await readCloud(v.cloud, Float32Array, 3, (p) => about(frame.toCrs(p)))
    : await readCloud(v.cloud, Float64Array, numberArg(v, 'width', 3), about)
  const { stride } = cloudExport(run.result, v.cloud, cloud.length / 3)
  if (stride !== 1)
    throw new Error('the file does not hold every point of the run: export it with exportCloudsProject: "all"')
  return cloudProduct(cloud)
}

async function maskCorners(cfg, configPath, origin) {
  if (!cfg.mask) return null
  const corners = Array.isArray(cfg.mask)
    ? cfg.mask
    : JSON.parse(await readFile(resolve(dirname(configPath), cfg.mask), 'utf8'))
  return corners.map(([x, y]) => [x - origin[0], y - origin[1]])
}

/** The surface scores of one product (or of none: the scan is prepared), as the CLI prints them. */
export async function surfaceScore(v, log = (m) => console.error(`== ${m}`)) {
  required(v, 'config')
  const products = ['cloud', 'dem', 'mesh'].filter((k) => v[k])
  if (products.length > 1) throw new Error('give one of --cloud, --dem and --mesh')
  const config = JSON.parse(await readFile(v.config, 'utf8'))
  const cfg = config.reference?.lidar
  if (!cfg) throw new Error(`${v.config}: no reference.lidar`)
  const surface = await openSurface(cfg, log)
  const { key, ...about } = surface.meta
  const scan = createHash('sha256').update(key).digest('hex')
  if (!products.length) return { scan, ...about }
  const tolerances = listArg(v, 'tolerances', TOLERANCES)
  const options = { tolerances, samples: numberArg(v, 'samples', 1_000_000), seed: numberArg(v, 'seed', 1) }
  const stepCell = numberArg(v, 'step-cell', STEPS.cell)
  const mask = await maskCorners(cfg, v.config, surface.origin)
  const product = await loadProduct(v, surface, cfg.crs)
  const score = scoreSurface(surface, product, { ...options, stepCell, mask, log })
  const run = v.run ? await readRun(v.run) : null
  return {
    basis: { scorer: 'lidar', against: 'truth', product: products[0], scan, crs: cfg.crs ?? null, mask, ...options },
    heights: heightDatums(cfg.verticalDatum, run?.georef?.verticalDatum),
    // What compare.mjs reads.
    shares: {
      coveragePct: 100 - (score.classes.smooth.missingPct ?? 100),
      insidePct: 100 - (score.outsideScanPct ?? 0),
    },
    figures: [
      'classes.smooth.median',
      'classes.smooth.nmad',
      ...tolerances.map((t) => `classes.smooth.fScore.${toleranceName(t)}`),
      'classes.vegetation.median',
      'air.false2m.pct',
      'air.false5m.pct',
      'air.above2m.pct',
      'air.above5m.pct',
      'raisedLacking.pct',
      'thinThings.hanging.pct',
      'thinThings.poles.pct',
      ...(v.dem ? ['highest', 'mean'].flatMap((k) => [`steps.${k}.within1.rmse`, `steps.${k}.away.rmse`]) : []),
      'alignment.bendCm',
      'alignment.scalePct',
    ],
    ...score,
  }
}

async function flatCheck([lasPath, cfgPath, maxArg]) {
  if (!lasPath || !cfgPath) {
    console.error('usage: node scripts/bench/score/lidar-score.mjs <cloud.las> <bench config.json> [maxPoints]')
    process.exit(2)
  }
  const cfg = JSON.parse(await readFile(cfgPath, 'utf8'))
  const lidarCfg = cfg.reference?.lidar
  if (!lidarCfg) throw new Error(`${cfgPath}: no reference.lidar`)
  const { points, count, stride } = await lasPoints(lasPath, Number(maxArg ?? 1_000_000))
  const grid = await loadLidarGrid(lidarCfg, (msg) => console.error(`== ${msg}`))
  const r = lidarCheckGrid(points, grid, { flatRangeM: lidarCfg.flatRangeM ?? 0.15 })
  console.log(JSON.stringify({ file: lasPath, lasPoints: count, stride, ...r }))
}

// The second way is by place: a first argument that is no option.
const args = process.argv.slice(2)
const main = !!process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (main && args.length && !args[0].startsWith('--')) await flatCheck(args)
else
  await runScorer(import.meta.url, {
    usage:
      'lidar-score.mjs --config config.json [--cloud x --run out.json | --dem x.tif | --mesh x.ply] ' +
      '[--tolerances 0.05,0.1] [--samples n] [--seed 1] [--step-cell 0.25] [--out x.json]\n' +
      '   or: lidar-score.mjs <cloud.las> <bench config.json> [maxPoints]',
    options: ['config', 'cloud', 'run', 'width', 'dem', 'mesh', 'tolerances', 'samples', 'seed', 'step-cell'],
    run: (v) => surfaceScore(v),
  })
