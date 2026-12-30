// The truth of a synthetic survey (../synth/survey/) and the pixel geometry that every true
// input is made with: cameras and rays in east-north-up metres about the survey's origin,
// true depth along the optical axis at any pixel of a photo as recorded (with its lens).

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { truthDepthFiles } from '../score/depth.mjs'
import { pointAt } from '../score/lib/camera.mjs'
import { between, crsFrame, enuFrame } from '../score/lib/frames.mjs'
import { byStem, readCameras } from '../score/lib/inputs.mjs'
import { outline } from '../score/lib/mesh.mjs'
import { stem } from '../ref/ref-score.mjs'

/**
 * A survey's `truth/` folder → its cameras (by photo stem), lens, frames and depth planes.
 */
export async function openSurvey(dir) {
  const doc = await readCameras(join(dir, 'cameras.json'))
  const files = await truthDepthFiles(join(dir, 'depth'))
  const { width, height } = doc.lens
  const enu = enuFrame(doc.origin)
  const toCrs = between(enu, crsFrame(doc.crs))
  let held = null
  return {
    dir,
    ...doc,
    enu,
    toCrs,
    /** The outline of the true camera positions, in the CRS of the rasters: the scored area. */
    hull: outline(Float64Array.from([...doc.cameras.values()].flatMap((c) => toCrs(c.C)))),
    camera(name) {
      const c = doc.cameras.get(stem(name))
      if (!c) throw new Error(`the truth has no camera for the photo "${name}"`)
      return c
    },
    /** The true depths of one photo, row by row; a value ≤ 0 is sky. The last one read is kept. */
    async depth(name) {
      const key = stem(name)
      if (held?.key === key) return held.plane
      const file = files.get(key)
      if (!file) throw new Error(`the truth has no depth for the photo "${name}"`)
      const bytes = await readFile(file)
      if (bytes.length !== 4 * width * height) throw new Error(`${file} is not ${width} × ${height} depths`)
      held = { key, plane: new Float32Array(bytes.buffer, bytes.byteOffset, width * height) }
      return held.plane
    },
  }
}

export const photoNames = (cameras) =>
  byStem(
    cameras.map((n) => [n, n]),
    'the photos',
  )

/** R·(X − C): a world point in the camera's frame (x right, y down, z forward). */
export function cameraPoint({ R, C }, X) {
  const x = X[0] - C[0],
    y = X[1] - C[1],
    z = X[2] - C[2]
  return [
    R[0][0] * x + R[0][1] * y + R[0][2] * z,
    R[1][0] * x + R[1][1] * y + R[1][2] * z,
    R[2][0] * x + R[2][1] * y + R[2][2] * z,
  ]
}

/** C + Rᵀ·p: a point of the camera's frame in the world. */
export function worldPoint({ R, C }, x, y, z) {
  return [
    C[0] + R[0][0] * x + R[1][0] * y + R[2][0] * z,
    C[1] + R[0][1] * x + R[1][1] * y + R[2][1] * z,
    C[2] + R[0][2] * x + R[1][2] * y + R[2][2] * z,
  ]
}

/** The ray (x, y at z = 1, camera frame) of every pixel of the lens: Float32 x, y, row by row. */
export function rayTable(lens) {
  const out = new Float32Array(2 * lens.width * lens.height)
  for (let v = 0, k = 0; v < lens.height; v++)
    for (let u = 0; u < lens.width; u++, k += 2) {
      const r = pointAt(lens, u, v, 1)
      out[k] = r[0]
      out[k + 1] = r[1]
    }
  return out
}

/**
 * The surface's normal at pixel (u, v) in the camera frame, towards the camera: from the
 * pixel `step` away on each axis, on the side where the depth changes less, so that an edge
 * is not read across. Null where the depth has no neighbour.
 */
export function normalAt(plane, rays, width, height, u, v, step = 2) {
  const z = plane[v * width + u]
  if (!(z > 0)) return null
  const at = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return null
    const i = y * width + x
    const d = plane[i]
    return d > 0 ? [rays[2 * i] * d, rays[2 * i + 1] * d, d] : null
  }
  const p = at(u, v)
  const along = (dx, dy) => {
    const ahead = at(u + dx, v + dy),
      behind = at(u - dx, v - dy)
    if (ahead && (!behind || Math.abs(ahead[2] - z) <= Math.abs(behind[2] - z)))
      return [ahead[0] - p[0], ahead[1] - p[1], ahead[2] - p[2]]
    return behind ? [p[0] - behind[0], p[1] - behind[1], p[2] - behind[2]] : null
  }
  const a = along(step, 0),
    b = along(0, step)
  if (!a || !b) return null
  let n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const length = Math.hypot(...n) * (n[0] * p[0] + n[1] * p[1] + n[2] * p[2] > 0 ? -1 : 1)
  return length ? n.map((v) => v / length) : null
}
