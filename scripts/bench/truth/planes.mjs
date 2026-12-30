// The true planes of a depth map: at each pixel of the map's pinhole camera, the depth and
// the normal that the true surface has where the true lens records that ray. A map is given
// for the camera that the run has, which is the true one when the run started from it.

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { depthAt, photoPixel } from '../score/lib/camera.mjs'
import { normalAt, rayTable } from './survey.mjs'

/**
 * @param map  {width, height, K: {fx, fy, cx, cy}}, pixel centres at whole numbers
 * @param lens  the true lens of the photo
 * @param truth  the true depths of the photo, at the lens's size
 * @param rays  rayTable(lens)
 * → { depth: Float32Array (0 where none), normals: Float32Array (3 a pixel, camera frame) }
 */
export function truePlanes(map, lens, truth, rays) {
  const { width, height, K } = map
  const depth = new Float32Array(width * height),
    normals = new Float32Array(3 * width * height)
  for (let v = 0, i = 0; v < height; v++)
    for (let u = 0; u < width; u++, i++) {
      // Where the map has no surface, a normal towards the camera: it is read with no depth.
      normals[3 * i + 2] = -1
      const p = photoPixel(lens, [(u - K.cx) / K.fx, (v - K.cy) / K.fy, 1])
      if (!p) continue
      const z = depthAt(truth, lens.width, lens.height, p[0], p[1])
      if (!(z > 0)) continue
      depth[i] = z
      const n = normalAt(
        truth,
        rays,
        lens.width,
        lens.height,
        Math.min(lens.width - 1, Math.max(0, Math.round(p[0]))),
        Math.min(lens.height - 1, Math.max(0, Math.round(p[1]))),
      )
      if (n) normals.set(n, 3 * i)
    }
  return { depth, normals }
}

/**
 * The files that the page's writeDepthMaps reads, `<photo>.depth` and `<photo>.normals`, for
 * the maps of `maps` ([{name, width, height, K}]) into `dir`. → their paths.
 */
export async function writeTruePlanes(survey, maps, dir) {
  const rays = rayTable(survey.lens)
  const files = []
  for (const map of maps) {
    const planes = truePlanes(map, survey.lens, await survey.depth(map.name), rays)
    for (const [kind, values] of Object.entries(planes)) {
      const file = join(dir, `${map.name}.${kind}`)
      await writeFile(file, values)
      files.push(file)
    }
  }
  return files
}
