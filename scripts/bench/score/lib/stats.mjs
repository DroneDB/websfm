// Order statistics of more values than fit in memory: a histogram over the upper bits of
// each value as a float32 (sign, exponent and 14 bits of the mantissa). A quantile is the
// mean of the values of its bin, so it is within 6 parts in 100,000 of the exact one,
// exact when a bin holds one value, and the same in any order.

import { NMAD_K } from '../../../../src/core/constants.js'
import { quantileSorted } from '../../../../src/core/stats.js'

const BITS = 14
const SHIFT = 23 - BITS
const HALF = 2 ** (8 + BITS)
const float = new Float32Array(1)
const word = new Uint32Array(float.buffer)

export function createHistogram() {
  const counts = new Uint32Array(2 * HALF),
    sums = new Float64Array(2 * HALF)
  let n = 0
  return {
    get count() {
      return n
    },
    add(v) {
      float[0] = v === 0 ? 0 : v
      const bin = word[0] >>> SHIFT
      counts[bin]++
      sums[bin] += v
      n++
    },
    /** The value at the q-quantile's rank. */
    quantile(q) {
      if (!n) throw new Error('no values to take a quantile of')
      const rank = Math.floor(q * (n - 1) + 0.5)
      let before = 0
      // Negative values first, the largest magnitude first; then zero and upwards.
      for (let k = 0; k < 2 * HALF; k++) {
        const bin = k < HALF ? 2 * HALF - 1 - k : k - HALF
        before += counts[bin]
        if (before > rank) return sums[bin] / counts[bin]
      }
      throw new Error('quantile out of range')
    },
  }
}

export const NMAD = NMAD_K

/** p50, p95 and the mean of values that do fit in memory. */
export function summary(values) {
  if (!values.length) throw new Error('no values to summarise')
  const sorted = Float64Array.from(values).sort()
  let sum = 0
  for (const v of sorted) sum += v
  return { p50: quantileSorted(sorted, 0.5), p95: quantileSorted(sorted, 0.95), mean: sum / sorted.length }
}
