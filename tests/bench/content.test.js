// What two products hold, compared: the same place of the ground, whatever cells and extent
// each product has.
import { describe, expect, it } from 'vitest'
import {
  compareGrids,
  comparePatches,
  createGroundGrid,
  createHeightContent,
  createOrthoContent,
  createTextureContent,
} from './content.js'

const SIZE = 384 // cells a side, of 0.25 m: 96 m of ground
const GSD = 0.25
const AT = { originX: 1000, originY: 2096 }

const heightAt = (x, y) => 200 + 5 * Math.sin(x / 20) + 0.1 * (y - 2000)
function heights({ rise = 0, crop = 0, gsd = GSD, hole = false } = {}) {
  const width = Math.round(((SIZE - crop) * GSD) / gsd)
  const originX = AT.originX + crop * GSD
  const content = createHeightContent({ width, height: width, gsd, originX, originY: AT.originY, noData: -9999 })
  const rows = 50
  for (let y = 0; y < width; y += rows) {
    const values = new Float32Array(Math.min(rows, width - y) * width)
    for (let i = 0; i < values.length; i++) {
      const c = i % width,
        r = y + Math.floor(i / width)
      const x = originX + (c + 0.5) * gsd
      values[i] = hole && x < 1048 ? -9999 : heightAt(x, AT.originY - (r + 0.5) * gsd) + rise
    }
    content.addRows(y, values)
  }
  return content.finish()
}

describe('heights', () => {
  const base = heights()

  it('are the same for another extent and another cell size', () => {
    expect(base.heightMean).toBeGreaterThan(200)
    expect(base.heightMad).toBeGreaterThan(1)
    for (const other of [heights({ crop: 5 }), heights({ gsd: 0.24 })]) {
      const c = compareGrids(base.heights, other.heights)
      expect(c.p95).toBeLessThan(0.1)
      expect(c.missing).toBeLessThan(0.05)
    }
  })

  it('show a rise, and the ground that is gone', () => {
    const risen = compareGrids(base.heights, heights({ rise: 1 }).heights)
    expect(risen.bias[0]).toBeCloseTo(1, 2)
    expect(risen.p95).toBeCloseTo(1, 2)
    expect(heights({ hole: true }).covered).toBe((SIZE * SIZE) / 2)
    expect(compareGrids(base.heights, heights({ hole: true }).heights).missing).toBeCloseTo(0.5, 1)
    expect(compareGrids(base.heights, undefined).error).toMatch(/none/)
  })
})

// Detail at every scale down to a metre, so that a shift of a cell can be seen.
const shade = (x, y) => {
  let v = 110
  for (const [k, a] of [
    [0.9, 18],
    [2.1, 14],
    [3.7, 9],
  ])
    v += a * Math.sin(k * x + 1.3 * Math.sin(0.4 * y)) * Math.cos(k * 0.8 * y + Math.sin(0.3 * x))
  return v
}
function ortho({ shift = 0, crop = 0, black = false, samples = 4 } = {}) {
  const width = SIZE - crop
  const originX = AT.originX + crop * GSD
  const content = createOrthoContent({
    width,
    height: width,
    gsd: GSD,
    originX,
    originY: AT.originY,
    samples,
  })
  const bytes = new Uint8Array(width * width * samples)
  for (let i = 0; i < width * width; i++) {
    const c = i % width,
      r = Math.floor(i / width)
    const v = black ? 0 : shade(originX + (c + 0.5) * GSD - shift, AT.originY - (r + 0.5) * GSD)
    bytes.set([v, v * 0.9, v * 0.8, 255].slice(0, samples), i * samples)
  }
  content.addRows(0, bytes.subarray(0, width * samples * 100))
  content.addRows(100, bytes.subarray(width * samples * 100))
  return content.finish()
}

describe('an orthophoto', () => {
  const base = ortho()

  it('is the same with another extent, and without an alpha', () => {
    for (const other of [ortho({ crop: 3 }), ortho({ samples: 3 })]) {
      expect(compareGrids(base.colours, other.colours).p95).toBeLessThan(1)
      expect(comparePatches(base.patches, other.patches)).toMatchObject({ lost: 0, shift: expect.closeTo(0, 1) })
    }
  })

  it.each([1, 3])('shows a shift of %i cells', (cells) => {
    const c = comparePatches(base.patches, ortho({ shift: cells * GSD }).patches)
    expect(c.patches).toBeGreaterThan(10)
    expect(c.shift).toBeGreaterThan(cells - 0.2)
    expect(c.shift).toBeLessThan(cells + 0.2)
  })

  it('shows other colours, and a shift too far to follow', () => {
    expect(compareGrids(base.colours, ortho({ black: true }).colours).p95).toBeGreaterThan(80)
    expect(comparePatches(base.patches, ortho({ black: true }).patches).lost).toBe(1)
    expect(comparePatches(base.patches, ortho({ shift: 40 * GSD }).patches).lost).toBeGreaterThan(0.5)
  })
})

describe('a texture', () => {
  // A square of the ground, 32 × 32 quads, on two pages: one half each.
  const N = 32
  function mesh({ black = -1, flip = false } = {}) {
    const pos = [],
      idx = [],
      uv = []
    const groups = [0, 1].map((page) => ({ page, start: page * N * N, count: N * N }))
    for (let page = 0; page < 2; page++)
      for (let r = 0; r < N; r++)
        for (let c = page * (N / 2); c < (page + 1) * (N / 2); c++) {
          const v = pos.length / 3
          for (const [dx, dy] of [
            [0, 0],
            [1, 0],
            [0, 1],
            [1, 1],
          ]) {
            pos.push(c + dx, r + dy, 0)
            const u = (c - page * (N / 2) + dx) / (N / 2)
            uv.push(flip ? 1 - u : u, (r + dy) / N)
          }
          idx.push(v, v + 1, v + 2, v + 1, v + 3, v + 2)
        }
    const content = createTextureContent({ pos, idx, uv, groups })
    for (let page = 0; page < 2; page++) {
      const data = new Uint8ClampedArray(64 * 64 * 4)
      for (let i = 0; i < 64 * 64; i++) {
        const u = flip ? 63 - (i % 64) : i % 64
        const v = page === black ? 0 : 60 * page + 2 * u + 10 * (Math.floor(i / 64) % 2)
        data.set([v, v, v, 255], 4 * i)
      }
      content.addPage(page, { width: 64, height: 64, data })
    }
    return content.finish()
  }
  const base = mesh()

  it('is the same with another layout of its pages, and shows a black one', () => {
    const other = mesh({ flip: true })
    expect(compareGrids(base.colours, other.colours).p95).toBeLessThan(5)
    expect(other.sharpness / base.sharpness).toBeCloseTo(1, 1)
    const black = mesh({ black: 1 })
    expect(compareGrids(base.colours, black.colours).p95).toBeGreaterThan(50)
    expect(black.sharpness).toBeLessThan(0.7 * base.sharpness)
  })
})

describe('the grid', () => {
  it('leaves out a cell that is less than half full', () => {
    const grid = createGroundGrid({ bounds: [0, 0, 24, 24] })
    expect(grid.step).toBe(1)
    for (let i = 0; i < 4; i++) grid.add(0.5, 0.5, [8])
    grid.add(1.5, 0.5, [9])
    expect(grid.finish({ full: 4, decimals: 1 }).values.split(' ').slice(0, 3)).toEqual(['8', '-', '-'])
  })
})
