import { describe, it, expect } from 'vitest'
import { exposureLevel, levelFactors } from './exposureLevel.js'

// A strip of 400 × 40 cells with a lattice point every 4: photo 0 colours the left half and
// sees 250 columns, photo 1 the same from the right, gains 1.5 and 1/1.5.
function strip() {
  const col = [],
    row = [],
    source = [],
    sightings = new Uint32Array(2)
  for (let y = 2; y < 40; y += 4)
    for (let x = 2; x < 400; x += 4) {
      col.push(x)
      row.push(y)
      source.push(x < 200 ? 0 : 1)
      sightings[0] += x < 250
      sightings[1] += x >= 150
    }
  const gains = Float64Array.of(1.5, 1.5, 1.5, 1 / 1.5, 1 / 1.5, 1 / 1.5)
  return { width: 400, height: 40, step: 4, col, row, source, sightings, gains }
}

describe('exposureLevel', () => {
  it("keeps each side's own exposure, with no step between them", () => {
    const level = exposureLevel(strip())
    const at = (x) => levelFactors(level, x, 20, [0, 0, 0])[1]
    // Far from the border each photo's gain is undone: its own look.
    expect(at(10) * 1.5).toBeCloseTo(1, 1)
    expect(at(390) / 1.5).toBeCloseTo(1, 1)
    // Between, the factor changes without a step.
    let worst = 0
    for (let x = 1; x < 400; x++) worst = Math.max(worst, Math.abs(Math.log(at(x) / at(x - 1))))
    expect(worst).toBeLessThan(0.02)
  })
})
