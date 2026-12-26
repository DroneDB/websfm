// The t interval of a paired comparison, and the pairs a campaign needs.
import { describe, expect, it } from 'vitest'
import { pairedRatio, pairsNeeded, tCritical } from './stats.mjs'

describe('Student t', () => {
  it('matches the 95 % two-sided table', () => {
    const table = { 1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 7: 2.365, 9: 2.262, 11: 2.201, 19: 2.093 }
    for (const [df, t] of Object.entries(table)) expect(tCritical(Number(df))).toBeCloseTo(t, 3)
    expect(tCritical(30)).toBeCloseTo(2.042, 3)
    expect(tCritical(5, 0.99)).toBeCloseTo(4.032, 3)
  })

  it('takes the interval of the mean of ln(B/A)', () => {
    const logs = [0.01, -0.02, 0.03, 0.0, 0.02, 0.02]
    const r = pairedRatio(logs.map((x) => ({ a: 10, b: 10 * Math.exp(x) })))
    // mean 0.01, sd sqrt(0.0016 / 5), half width 2.571 sd / sqrt(6)
    expect(r.ratio).toBeCloseTo(Math.exp(0.01), 10)
    expect(r.halfWidth).toBeCloseTo((2.571 * Math.sqrt(0.00032)) / Math.sqrt(6), 5)
    expect(r.low).toBeCloseTo(Math.exp(0.01 - r.halfWidth), 10)
    expect(r.high).toBeCloseTo(Math.exp(0.01 + r.halfWidth), 10)
    expect(pairedRatio([{ a: 1, b: 2 }])).toMatchObject({ pairs: 1, ratio: 2, low: null, halfWidth: null })
    expect(pairedRatio([])).toBeNull()
  })

  it('fixes an even number of pairs from 6 to 20 from an A/A variation, or gives up', () => {
    expect(pairsNeeded(0.001, 0.02)).toBe(6)
    // 2.262 · 0.026 / sqrt(10) = 0.0186 fits ln 1.02 = 0.0198; 8 pairs give 0.0217.
    expect(pairsNeeded(0.026, 0.02)).toBe(10)
    expect(pairsNeeded(0.2, 0.02)).toBeNull()
  })
})
