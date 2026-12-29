import { describe, it, expect } from 'vitest'
import { exposureLevel, levelFactors, levelledGains } from './exposureLevel.js'

// A strip of 400 × 40 cells with a lattice point every 4: photo 0 sees the left 250
// columns, photo 1 the right 250, gains 1.5 and 1/1.5.
function strip() {
  const col = [],
    row = [],
    pt = [],
    img = []
  for (let y = 2; y < 40; y += 4)
    for (let x = 2; x < 400; x += 4) {
      const p = col.push(x) - 1
      row.push(y)
      for (const [i, sees] of [x < 250, x >= 150].entries())
        if (sees) {
          pt.push(p)
          img.push(i)
        }
    }
  const gains = Float64Array.of(1.5, 1.5, 1.5, 1 / 1.5, 1 / 1.5, 1 / 1.5)
  return { col: Int32Array.from(col), row: Int32Array.from(row), seen: [{ pt, img }], gains }
}

describe('exposureLevel', () => {
  it("keeps each side's own exposure, with no step between them", () => {
    const { col, row, seen, gains } = strip()
    const level = exposureLevel({ width: 400, height: 40, step: 4, col, row, seen, images: 2, gains })
    const at = (x) => levelFactors(level, x, 20, [0, 0, 0])[1]
    // Far from the overlap each photo's gain is undone: its own look.
    expect(at(10) * 1.5).toBeCloseTo(1, 1)
    expect(at(390) / 1.5).toBeCloseTo(1, 1)
    // Between, the factor changes without a step.
    let worst = 0
    for (let x = 1; x < 400; x++) worst = Math.max(worst, Math.abs(Math.log(at(x) / at(x - 1))))
    expect(worst).toBeLessThan(0.02)
  })

  it('leaves a photo that every neighbour exposed alike at its own gain', () => {
    const { seen, col } = strip()
    const gains = Float64Array.from({ length: 6 }, () => 2)
    const obs = { pt: seen[0].pt, img: seen[0].img }
    expect(Array.from(levelledGains(obs, gains, col.length, 2), (g) => +g.toFixed(9))).toEqual([1, 1, 1, 1, 1, 1])
  })
})
