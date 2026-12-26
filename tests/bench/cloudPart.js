// The points of a cloud that an export takes, one part at a time: a string of the page
// holds no more than a few million of them.

/**
 * @param {object} o
 * @param {number} o.totalPoints of the cloud
 * @param {number | null} [o.maxPoints] take every `stride`-th point so that no more come out;
 * null: all of them
 * @param {number} o.width values a point
 * @param {number} o.start first point of this part, `count`: how many, both among those taken
 * @param {number} o.count
 * @param {(i: number) => number[]} valuesOf the values of the cloud's point i
 * @returns {{ totalPoints: number, points: number, stride: number, width: number, values: Float64Array }}
 * `points`: those taken, over all parts
 */
export function cloudPart({ totalPoints, maxPoints = null, width, start, count }, valuesOf) {
  const stride = maxPoints ? Math.max(1, Math.ceil(totalPoints / maxPoints)) : 1
  const points = Math.ceil(totalPoints / stride)
  const values = new Float64Array(width * Math.max(0, Math.min(count, points - start)))
  for (let k = 0; k < values.length; k += width) values.set(valuesOf((start + k / width) * stride), k)
  return { totalPoints, points, stride, width, values }
}
