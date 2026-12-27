import { describe, expect, it } from 'vitest'
import { closeSmallHoles } from './terrainHoles.js'

// A sloped grid 24 cells wide and 540 rows high, more than one pass reads, with holes:
// a small one across the two passes, a large one, and one at the grid's edge.
const width = 24,
  height = 540
const slope = (x, y) => x + y / 10
const inHole = (x, y, [x0, y0, w, h]) => x >= x0 && x < x0 + w && y >= y0 && y < y0 + h
const holes = { small: [5, 510, 3, 4], large: [10, 100, 8, 8], edge: [0, 300, 2, 2] }
const data = new Float32Array(width * height)
for (let y = 0; y < height; y++)
  for (let x = 0; x < width; x++)
    data[y * width + x] = Object.values(holes).some((h) => inHole(x, y, h)) ? NaN : slope(x, y)
const dem = { width, height, read: (row, rows) => data.subarray(row * width, (row + rows) * width) }

describe('closeSmallHoles', () => {
  it('closes the enclosed holes up to the limit, from their borders, and no other', async () => {
    const closed = await closeSmallHoles(dem, 12)
    expect(closed).toMatchObject({ holes: 1, cells: 12 })
    const read = await closed.read(0, height)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const z = read[y * width + x]
        if (inHole(x, y, holes.small)) expect(Math.abs(z - slope(x, y))).toBeLessThan(1)
        else expect(z).toBe(data[y * width + x])
      }
    // Read in two parts, the values are the same; the DEM is as it was.
    expect([...(await closed.read(512, 4))]).toEqual([...read.subarray(512 * width, 516 * width)])
    expect(data[510 * width + 5]).toBeNaN()
  })

  it.each([
    [64, 2, 76],
    [11, 0, 0],
    [0, 0, 0],
  ])('closes with a limit of %i cells %i holes', async (limit, n, cells) => {
    expect(await closeSmallHoles(dem, limit)).toMatchObject({ holes: n, cells })
  })
})
