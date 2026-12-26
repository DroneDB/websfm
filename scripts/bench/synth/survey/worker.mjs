// One worker of the renderer's pool: texture pages, rays, photos, rasters, sensor.

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { parentPort, workerData } from 'node:worker_threads'
import { makeCaster } from './bvh.mjs'
import { makeSurveyFrame } from './frame.mjs'
import { decodePng } from './png.mjs'
import { fillRays, rasterBand, renderBand } from './render.mjs'
import { finishBand } from './sensor.mjs'
import { copyTiles } from './textures.mjs'

let scene = null,
  caster = null
const frame = makeSurveyFrame(workerData.frame)

const jobs = {
  // Returns the file's hash, for the manifest.
  page({ path, page }) {
    const bytes = readFileSync(path)
    copyTiles(decodePng(bytes, new Uint8Array(page.width * page.height * 3)), page)
    return createHash('sha256').update(bytes).digest('hex')
  },
  scene(data) {
    scene = data
    caster = makeCaster(scene)
  },
  rays: ({ lens, n, rays, y0, y1 }) => fillRays(lens, n, rays, y0, y1),
  photo: ({ camera, lens, n, sky, rays, y0, y1, colour, depth }) =>
    renderBand(scene, caster, camera, lens, n, sky, rays, y0, y1, colour, depth),
  raster: ({ raster, row0, row1, heights, rgb }) => rasterBand(scene, caster, frame, raster, row0, row1, heights, rgb),
  finish: ({ colour, width, height, sensor, y0, y1, out }) => finishBand(colour, width, height, sensor, y0, y1, out),
}

parentPort.on('message', ({ id, kind, args }) => {
  try {
    parentPort.postMessage({ id, result: jobs[kind](args) })
  } catch (error) {
    parentPort.postMessage({ id, error: error.stack })
  }
})
