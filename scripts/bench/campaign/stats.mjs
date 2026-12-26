// The statistics of a paired comparison: the t interval of the mean of ln(B/A).

/**
 * P(|T| < t) for Student's t with a whole number of degrees of freedom: the finite series of
 * Abramowitz and Stegun 26.7.3 and 26.7.4.
 */
export function tWithin(t, df) {
  const angle = Math.atan(t / Math.sqrt(df))
  const cos2 = Math.cos(angle) ** 2
  const odd = df % 2 === 1
  let term = odd ? Math.cos(angle) : 1
  let sum = 0
  for (let k = odd ? 3 : 2; k <= df; k += 2) {
    sum += term
    term *= (cos2 * (k - 1)) / k
  }
  const series = Math.sin(angle) * sum
  return odd ? (2 / Math.PI) * (angle + series) : series
}

/** The two-sided critical value: |T| is below it with probability `level`. */
export function tCritical(df, level = 0.95) {
  if (!Number.isInteger(df) || df < 1) throw new Error(`degrees of freedom: ${df}`)
  let low = 0
  let high = 1000
  for (let i = 0; i < 100; i++) {
    const mid = (low + high) / 2
    if (tWithin(mid, df) < level) low = mid
    else high = mid
  }
  return (low + high) / 2
}

/**
 * The ratio B/A of paired values with its 95 % interval. With one pair there is no interval.
 * `halfWidth` and `sd` are in ln units.
 * @param {{ a: number, b: number }[]} pairs positive values
 */
export function pairedRatio(pairs) {
  const n = pairs.length
  if (!n) return null
  const logs = pairs.map(({ a, b }) => Math.log(b / a))
  const mean = logs.reduce((s, x) => s + x, 0) / n
  const sd = n > 1 ? Math.sqrt(logs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : null
  const halfWidth = n > 1 ? (tCritical(n - 1) * sd) / Math.sqrt(n) : null
  return {
    pairs: n,
    ratio: Math.exp(mean),
    low: n > 1 ? Math.exp(mean - halfWidth) : null,
    high: n > 1 ? Math.exp(mean + halfWidth) : null,
    sd,
    halfWidth,
  }
}

export const MIN_PAIRS = 6
export const MAX_PAIRS = 20

/** Whether an interval is narrow enough to show a change of `limit` (0.02 = 2 %). */
export const narrowEnough = (halfWidth, limit) => halfWidth != null && halfWidth <= Math.log1p(limit)

/**
 * The pairs a campaign needs, from the standard deviation of ln(B/A) of an A/A comparison:
 * the smallest even number whose half width is not larger than the limit. Null when
 * MAX_PAIRS are not enough ("not proved").
 */
export function pairsNeeded(sd, limit) {
  for (let n = MIN_PAIRS; n <= MAX_PAIRS; n += 2)
    if (narrowEnough((tCritical(n - 1) * sd) / Math.sqrt(n), limit)) return n
  return null
}
