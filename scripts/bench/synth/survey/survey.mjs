// Renders one synthetic survey from a textured model: photos in three variants, exact
// cameras and depth, surface, orthophoto and mesh, and a manifest of hashes.
//
//   photos/gps    blurred and noisy, EXIF positions with the error of a consumer receiver
//   photos/rtk    the same pixels, positions with the error of a fixed RTK solution, tagged so
//   photos/clean  no blur and no noise, exact positions

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { shared, makeCaster } from './bvh.mjs'
import { idealRay, rotationFromAttitude } from './camera.mjs'
import { planFlight } from './flight.mjs'
import { makeSurveyFrame } from './frame.mjs'
import { hashTree, exifArgs, writeArray, writeExif, writeJpeg, writeMesh, writeRasters } from './outputs.mjs'
import { pngHeader } from './png.mjs'
import { bands, createPool } from './pool.mjs'
import { normalAt, seedOf } from './random.mjs'
import { makeScene, trianglesInView } from './scene.mjs'
import { noiseSeed } from './sensor.mjs'
import { copyTiles, layoutPages } from './textures.mjs'
import { NODATA } from './render.mjs'

export const VARIANTS = ['gps', 'rtk', 'clean']
const BAND = 16

const sum = (values) => values.reduce((a, b) => a + b, 0)

/** A raster grid of `cell` metres over `rect`, its edges on whole cells of the UTM grid. */
export function rasterGrid({ e0, n0, e1, n1 }, cell) {
  const west = Math.floor(e0 / cell),
    east = Math.ceil(e1 / cell),
    south = Math.floor(n0 / cell),
    north = Math.ceil(n1 / cell)
  return { e0: west * cell, n1: north * cell, cell, width: east - west, height: north - south }
}

// The median height of the ground below the nadir stations (what the flight is planned over).
function groundHeight(scene, frame, stations, top) {
  const caster = makeCaster(scene)
  const heights = []
  for (const s of stations) {
    if (s.tilt > 10) continue
    const [lat, lon] = frame.toGeodetic(s.e, s.n)
    const from = frame.geodeticToEnu(lat, lon, top),
      below = frame.geodeticToEnu(lat, lon, top - 1)
    if (caster.cast(...from, below[0] - from[0], below[1] - from[1], below[2] - from[2]) >= 0)
      heights.push(top - caster.t)
  }
  if (!heights.length) throw new Error('no station of the flight is over the model')
  return heights.sort((a, b) => a - b)[heights.length >> 1]
}

// The texture tiles under the wanted triangles, read from the model's pages.
async function loadPages(pool, scene, wanted, sources) {
  const used = new Set(scene.page.filter((_, i) => wanted[i]))
  const sizes = sources.map((source, p) => {
    if (!used.has(p)) return null
    const { width, height } = source.path ? pngHeader(readFileSync(source.path).subarray(0, 32)) : source
    return { width, height }
  })
  const pages = layoutPages(scene, wanted, sizes)
  const jobs = []
  pages.forEach((page, p) => {
    if (!page) return
    if (sources[p].path) jobs.push({ path: sources[p].path, page })
    else copyTiles(sources[p].data, page)
  })
  const hashes = await pool.map('page', jobs)
  return {
    pages,
    bytes: pages.reduce((sum, page) => sum + (page?.data.length ?? 0), 0),
    hashes: Object.fromEntries(jobs.map((job, k) => [basename(job.path), hashes[k]])),
  }
}

/**
 * @param {object} spec  see surveys.mjs
 * @param {object} model  from readObj
 * @param {string} out  the survey's folder
 * @param {{ workers?: number, only?: number[] | null, rasters?: boolean, log?: (s: string) => void }} [opts]
 *   `only`: the indices of the flight to render (a proof); the flight stays the same.
 *   `provenance` goes into render-log.json
 */
export async function renderSurvey(
  spec,
  model,
  out,
  { workers = 8, only = null, rasters = true, log, provenance = {} } = {},
) {
  const say = log ?? (() => {})
  const started = Date.now()
  const times = { photos: [] }
  const since = (t) => (Date.now() - t) / 1000
  const { lens, supersample: n } = spec
  if (n % 2 !== 1) throw new Error('supersample must be odd: the middle sample is the depth')

  const frameOptions = { crs: spec.crs, origin: spec.offset }
  const frame = makeSurveyFrame(frameOptions)
  const scene = makeScene(model, frame, spec)
  const top = scene.corners.reduce((max, v, i) => (i % 3 === 2 && v > max ? v : max), -Infinity) + 50
  const ground = groundHeight(scene, frame, planFlight(spec.name, spec.flight, top), top)
  const stations = planFlight(spec.name, spec.flight, ground + spec.flight.agl)
  const cameras = stations.map((s) => ({
    ...s,
    R: rotationFromAttitude(s.yaw, s.tilt, s.roll),
    C: frame.utmToEnu(s.e, s.n, s.h),
  }))
  const chosen = only ? only.map((i) => cameras[i]) : cameras
  const margin = spec.rasterMargin ?? 0
  const nadir = stations.filter((s) => s.tilt < 10)
  const rect = {
    e0: Math.min(...nadir.map((s) => s.e)) - margin,
    e1: Math.max(...nadir.map((s) => s.e)) + margin,
    n0: Math.min(...nadir.map((s) => s.n)) - margin,
    n1: Math.max(...nadir.map((s) => s.n)) + margin,
  }
  const grid = rasterGrid(rect, spec.cell)

  for (const dir of ['truth/depth', ...VARIANTS.map((v) => `photos/${v}`)])
    mkdirSync(join(out, dir), { recursive: true })
  const pool = createPool(workers, frameOptions)
  try {
    let t = Date.now()
    // The cells reach past `rect` to whole cells of the grid: a metre around covers them.
    const covered = {
      e0: grid.e0 - 1,
      e1: grid.e0 + grid.width * grid.cell + 1,
      n0: grid.n1 - grid.height * grid.cell - 1,
      n1: grid.n1 + 1,
    }
    const wanted = trianglesInView(scene, chosen, lens, rasters ? covered : null, idealRay)
    const { pages, bytes, hashes } = await loadPages(pool, scene, wanted, model.pages)
    say(
      `${scene.page.length} triangles; ground ${ground.toFixed(1)} m; ${(bytes / 1e9).toFixed(1)} GB of texture ` +
        `from ${Object.keys(hashes).length} of ${model.pages.length} pages`,
    )
    const { tri, bounds, links, uv, page } = scene
    await pool.all('scene', { tri, bounds, links, uv, page, pages })
    times.pages = since(t)

    t = Date.now()
    const { width, height } = lens
    const rays = shared(Float32Array, width * height * n * n * 2)
    await pool.map(
      'rays',
      bands(height, 64).map(([y0, y1]) => ({ lens, n, rays, y0, y1 })),
    )
    times.rays = since(t)

    const colour = shared(Float32Array, width * height * 3)
    const depth = shared(Float32Array, width * height)
    const file = shared(Uint8Array, width * height * 3)
    // The standard deviations of each receiver's positions, across and up.
    const receivers = { gps: { h: spec.gpsSigma, v: spec.gpsSigma }, rtk: spec.rtkSigma }
    const skyShare = {}
    const measured = { gps: {}, rtk: {} }
    const backShare = {}
    for (const camera of chosen) {
      t = Date.now()
      const { R, C, name } = camera
      const met = await pool.map(
        'photo',
        bands(height, BAND).map(([y0, y1]) => ({
          camera: { R, C },
          lens,
          n,
          sky: spec.sky,
          rays,
          y0,
          y1,
          colour,
          depth,
        })),
      )
      const cast = since(t)
      const samples = width * height * n * n
      skyShare[name] = sum(met.map((m) => m.missed)) / samples
      backShare[name] = sum(met.map((m) => m.back)) / samples
      writeArray(join(out, 'truth/depth', name.replace(/\.jpg$/, '.f32')), depth)

      const sensors = {
        gps: { sigma: spec.blurSigma, noise: spec.noise, seed: noiseSeed(spec.name, name), chroma: '4:2:0' },
        clean: { sigma: 0, noise: null, seed: 0, chroma: '4:4:4' },
      }
      for (const [variant, sensor] of Object.entries(sensors)) {
        await pool.map(
          'finish',
          bands(height, 128).map(([y0, y1]) => ({ colour, width, height, sensor, y0, y1, out: file })),
        )
        writeJpeg(join(out, 'photos', variant, name), file, width, height, {
          quality: spec.jpegQuality,
          chroma: sensor.chroma,
        })
      }
      copyFileSync(join(out, 'photos/gps', name), join(out, 'photos/rtk', name))

      // The index in the whole flight, so that a proof writes the same tags.
      const index = cameras.indexOf(camera)
      const [lat, lon] = frame.toGeodetic(camera.e, camera.n)
      for (const [receiver, { h, v }] of Object.entries(receivers)) {
        const seed = seedOf(`${spec.name}/${name}/${receiver}`)
        const at = frame.toGeodetic(camera.e + h * normalAt(seed, 0), camera.n + h * normalAt(seed, 1))
        measured[receiver][name] = { lat: at[0], lon: at[1], altitude: camera.h + v * normalAt(seed, 2) }
      }
      const common = {
        lens,
        focalMm: spec.focalMm,
        make: 'Synthetic',
        model: `Survey ${spec.name}`,
        time: `2026:01:01 12:${String(Math.floor(index / 30)).padStart(2, '0')}:${String((index % 30) * 2).padStart(2, '0')}`,
      }
      const positions = {
        gps: measured.gps[name],
        rtk: { ...measured.rtk[name], rtk: spec.rtkSigma },
        clean: { lat, lon, altitude: camera.h, rtk: spec.rtkSigma },
      }
      for (const variant of VARIANTS)
        writeExif(join(out, 'photos', variant, name), exifArgs({ ...common, ...positions[variant] }))
      times.photos.push({ name, cast, total: since(t) })
      say(
        `${name}: cast ${cast.toFixed(1)} s, all ${since(t).toFixed(1)} s, sky ${(100 * skyShare[name]).toFixed(3)} %, ` +
          `back faces ${(100 * backShare[name]).toFixed(4)} %`,
      )
    }

    const truth = join(out, 'truth')
    const json = (file, value) => writeFileSync(join(out, file), JSON.stringify(value, null, 1) + '\n')
    json('truth/cameras.json', {
      origin: frame.origin,
      crs: frame.crs,
      cameras: Object.fromEntries(chosen.map(({ name, R, C }) => [name, { R, C }])),
      lens,
    })
    writeMesh(join(truth, 'mesh.ply'), scene)
    // The share of the samples of the photos, and of the raster cells, on the back of a triangle.
    const backFaces = { photos: backShare, allPhotos: sum(Object.values(backShare)) / chosen.length }

    if (rasters) {
      t = Date.now()
      const heights = shared(Float32Array, grid.width * grid.height)
      const rgb = shared(Uint8Array, grid.width * grid.height * 3)
      const raster = { ...grid, top }
      say(`rasters ${grid.width} × ${grid.height} cells of ${grid.cell} m`)
      const back = await pool.map(
        'raster',
        bands(grid.height, 32).map(([row0, row1]) => ({ raster, row0, row1, heights, rgb })),
      )
      times.rasterCast = since(t)
      let holes = 0
      for (let i = 0; i < heights.length; i++) if (heights[i] === NODATA) holes++
      writeRasters(truth, { heights, rgb }, grid, Number(spec.crs.split(':')[1]))
      times.rasters = since(t)
      grid.nodataShare = holes / heights.length
      backFaces.rasters = sum(back) / heights.length
      say(`back faces in the rasters: ${(100 * backFaces.rasters).toFixed(4)} % of the cells`)
    }
    say(`back faces in the photos: ${(100 * backFaces.allPhotos).toFixed(4)} % of the samples`)

    json('manifest.json', {
      name: spec.name,
      spec,
      groundHeight: ground,
      flightHeight: ground + spec.flight.agl,
      origin: frame.origin,
      crs: frame.crs,
      photos: chosen.length,
      grid: rasters ? grid : null,
      skyShare,
      gpsPositions: measured.gps,
      rtkPositions: measured.rtk,
      texturePages: hashes,
      files: hashTree(out, ['manifest.json', 'render-log.json']),
    })
    times.total = since(started)
    json('render-log.json', { ...provenance, workers, ...times, backFaces })
    return { cameras: chosen, grid: rasters ? grid : null, frame, skyShare, times }
  } finally {
    await pool.close()
  }
}
