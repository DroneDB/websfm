import { shareableArray } from '../bigArray.js'

// Coordinate readers for a flat cloud { pos, origin? } or { count, pointAt }. `origin` (3) is
// set when the positions are stored relative to it — prepareCloudForExport's Float32 form
// for a cloud past the 2 GiB buffer wall (core/bufferLimit.js). Without it the readers
// return the stored numbers untouched (no "+ 0", which would turn −0 into 0).
// `pointAt(i)` → [x, y, z] is a cloud whose positions are made as they are read (a
// georeferenced export): no second array of them exists.
export function flatAxes({ pos, origin = null, pointAt = null }) {
  if (pointAt) {
    // A writer reads x, y and z of one point in turn: the point is made once for the three.
    let last = -1,
      p = null
    const point = (i) => {
      if (i !== last) {
        p = pointAt(i)
        last = i
      }
      return p
    }
    return [(i) => point(i)[0], (i) => point(i)[1], (i) => point(i)[2]]
  }
  if (!origin) return [(i) => pos[i * 3], (i) => pos[i * 3 + 1], (i) => pos[i * 3 + 2]]
  const [ox, oy, oz] = origin
  return [(i) => ox + pos[i * 3], (i) => oy + pos[i * 3 + 1], (i) => oz + pos[i * 3 + 2]]
}

/**
 * A flat cloud's positions as one Float64 xyz array of their own, absolute whatever form
 * the cloud has them in: for a reader that knows neither `origin` nor `pointAt`. Past one
 * buffer's wall the array is in shared memory (bigArray.js).
 */
export function absolutePositions(cloud, count = cloud.count) {
  const [getX, getY, getZ] = flatAxes(cloud)
  const pos = shareableArray(Float64Array, 3 * count)
  for (let i = 0; i < count; i++) {
    pos[3 * i] = getX(i)
    pos[3 * i + 1] = getY(i)
    pos[3 * i + 2] = getZ(i)
  }
  return pos
}

/** Whether `points` is a flat cloud (flatAxes reads it), not a list of point objects. */
export const isFlatCloud = (points) => !!(points && (points.pos || points.pointAt))
