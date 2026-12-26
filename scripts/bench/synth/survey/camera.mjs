// The survey's camera: a pinhole with the app's Brown lens, in the pixel convention of every
// K of the app (the first pixel's centre is 0, 0). World is ENU; the camera has x right,
// y down, z forward.

import { distortPixel, undistortPixel } from '../../../../src/core/sfm/distortion.js'

const RAD = Math.PI / 180

export const lensK = (lens) => ({ fx: lens.fx, fy: lens.fy, cx: lens.cx, cy: lens.cy })
export const lensDistortion = ({ k1, k2, k3, p1, p2 }) => ({ k1, k2, k3, p1, p2 })

/** The same lens for a photo `scale` times the size: the same field of view. */
export function scaledLens(lens, scale) {
  return {
    ...lens,
    width: Math.round(lens.width * scale),
    height: Math.round(lens.height * scale),
    fx: lens.fx * scale,
    fy: lens.fy * scale,
    cx: (lens.cx + 0.5) * scale - 0.5,
    cy: (lens.cy + 0.5) * scale - 0.5,
  }
}

/**
 * World-to-camera rotation of a camera that looks down, tilted `tilt` degrees from nadir
 * towards its heading `yaw` (degrees clockwise from north), rolled about its own axis.
 * The top of the photo points along the heading. Rows are the camera's axes in ENU.
 */
export function rotationFromAttitude(yaw, tilt, roll = 0) {
  const sy = Math.sin(yaw * RAD),
    cy = Math.cos(yaw * RAD),
    st = Math.sin(tilt * RAD),
    ct = Math.cos(tilt * RAD),
    sr = Math.sin(roll * RAD),
    cr = Math.cos(roll * RAD)
  const right = [cy, -sy, 0]
  const down = [-ct * sy, -ct * cy, -st]
  const forward = [st * sy, st * cy, -ct]
  return [right.map((v, i) => cr * v + sr * down[i]), down.map((v, i) => cr * v - sr * right[i]), forward]
}

/** The pixel where the camera `{R, C}` sees the ENU point `X`, and its depth along the axis. */
export function projectPoint(camera, lens, X) {
  const d = [X[0] - camera.C[0], X[1] - camera.C[1], X[2] - camera.C[2]]
  const [x, y, z] = camera.R.map((r) => r[0] * d[0] + r[1] * d[1] + r[2] * d[2])
  const p = distortPixel(lens.fx * (x / z) + lens.cx, lens.fy * (y / z) + lens.cy, lensK(lens), lensDistortion(lens))
  return { u: p.x, v: p.y, depth: z }
}

/** The ideal ray (x, y at z = 1, camera frame) that the lens records at pixel (u, v). */
export function idealRay(lens, u, v) {
  const p = undistortPixel(u, v, lensK(lens), lensDistortion(lens))
  return [(p.x - lens.cx) / lens.fx, (p.y - lens.cy) / lens.fy]
}
