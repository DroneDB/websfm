import { describe, expect, it } from 'vitest'
import { forecastRunBytes, storageShortfall } from './storageForecast.js'
import { planeBytes } from './dense/depthMapCodec.js'

const GiB = 1024 ** 3

describe('forecastRunBytes', () => {
  it('counts a depth map at its working size, at least its saved planes', () => {
    const bytes = forecastRunBytes('depth', { sizes: [{ width: 6000, height: 4000 }], maxDim: 1500 })
    const p = planeBytes(1500, 1000)
    expect(bytes).toBeGreaterThanOrEqual(p.depth + p.cost + p.nrm + p.rgb)
    expect(bytes).toBeLessThan(2 * (p.depth + p.cost + p.nrm + p.rgb))
  })

  it('never scales a photo smaller than the working size up', () => {
    const small = forecastRunBytes('depth', { sizes: [{ width: 800, height: 600 }], maxDim: 1500 })
    expect(small).toBe(forecastRunBytes('depth', { sizes: [{ width: 800, height: 600 }], maxDim: 0 }))
  })

  it('grows with the photos, keypoints, maps and grid cells', () => {
    expect(forecastRunBytes('detect', { images: 200, maxKeypoints: 10000 })).toBe(
      2 * forecastRunBytes('detect', { images: 100, maxKeypoints: 10000 }),
    )
    const maps = [{ width: 1500, height: 1000, validPx: 1e6 }]
    expect(forecastRunBytes('dense', { maps, views: 2 })).toBe(2 * forecastRunBytes('dense', { maps, views: 4 }))
    expect(forecastRunBytes('dem', { width: 2000, height: 2000 })).toBeGreaterThan(
      forecastRunBytes('ortho', { width: 2000, height: 2000 }),
    )
  })

  // What complete runs grew the disk by at most in the step: the photos the model placed, their
  // size, the working size, the orthophoto's grid.
  it.each([
    ['49', 4896, 3672, 1224, [6158, 4754], 0.57e9, 0.97e9],
    ['77', 4896, 3672, 1224, [6094, 4795], 1.06e9, 1.38e9],
    ['145', 4896, 3672, 1224, [6489, 12898], 1.93e9, 4.45e9],
    ['243', 4896, 3672, 1224, [7131, 13297], 3.25e9, 7.26e9],
    ['263', 4000, 3000, 1000, [4629, 8012], 2.37e9, 2.62e9],
    ['861', 4000, 3000, 1000, [7313, 13870], 8.69e9, 10.65e9],
  ])('covers what the maps and the orthophoto of %s photos took', (n, w, h, maxDim, grid, depth, ortho) => {
    const photos = Array.from({ length: +n }, () => ({ width: w, height: h }))
    const needs = (bytes) => storageShortfall(bytes, null).needBytes
    expect(needs(forecastRunBytes('depth', { sizes: photos, maxDim }))).toBeGreaterThan(depth)
    expect(needs(forecastRunBytes('ortho', { width: grid[0], height: grid[1], photos }))).toBeGreaterThan(ortho)
  })

  it('counts less of the photos for an orthophoto of coarser cells, never more than all', () => {
    const at = (gsd) => forecastRunBytes('ortho', { photos: [{ width: 4000, height: 3000 }], gsd, photoGsd: 0.02 })
    expect(at(0.08)).toBe(at(0.04) / 4)
    expect(at(0.01)).toBe(at(0.04))
  })

  it('says nothing for a step it does not know or an empty input', () => {
    expect(forecastRunBytes('mesh', {})).toBe(0)
    expect(forecastRunBytes('depth', {})).toBe(0)
  })
})

describe('storageShortfall', () => {
  it('is short when the forecast with its margin passes the free space', () => {
    const r = storageShortfall(4 * GiB, { usage: 6 * GiB, quota: 10 * GiB }, { margin: 1.25 })
    expect(r).toEqual({ short: true, needBytes: 5 * GiB, freeBytes: 4 * GiB })
    expect(storageShortfall(3 * GiB, { usage: 6 * GiB, quota: 10 * GiB }, { margin: 1.25 }).short).toBe(false)
  })

  it('never takes free space at the browser’s reporting cap for a limit', () => {
    const atCap = { usage: 1 * GiB, quota: 11 * GiB }
    expect(storageShortfall(50 * GiB, atCap, { capBytes: 9.5 * GiB }).short).toBe(false)
  })

  it('takes Firefox’s and Safari’s quota as the limit, at any size', () => {
    const tenFree = { usage: 1 * GiB, quota: 11 * GiB }
    expect(storageShortfall(50 * GiB, tenFree, { chromium: false }).short).toBe(true)
    expect(storageShortfall(50 * GiB, tenFree).short).toBe(false)
  })

  it('is never short without an estimate', () => {
    expect(storageShortfall(1e12, null).short).toBe(false)
    expect(storageShortfall(1e12, { usage: 1 }).short).toBe(false)
  })
})
