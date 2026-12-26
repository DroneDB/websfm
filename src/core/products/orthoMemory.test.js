import { describe, it, expect } from 'vitest'
import { planOrthoMemory } from './orthoMemory.js'

// A drone block: 77 photos of 18 MP with depth maps at a quarter of that, an ortho of
// 6,097 × 4,801 cells (9 blocks of 2,048²) over a DEM of 10 M cells, seven workers.
const MB = 2 ** 20,
  GB = 2 ** 30
const settings = { blend: 'mosaic', seamline: 'graphcut', seamBlend: 'multiband', colourBalance: true, fillRadius: 2 }
const block = {
  most: 7,
  split: true,
  width: 6097,
  height: 4801,
  settings,
  normalBlock: 2048,
  surface: 52 * MB,
  sharedSurface: true,
  fixed: 18 * MB,
  map: 5 * MB,
  maps: 77 * 5 * MB,
  surveyMap: 8 * MB,
  surveyDecode: 0,
  decode: 200 * MB,
  photo: 54 * MB,
  photos: 77 * 54 * MB,
  prefetch: 4,
  waiting: 2,
}
const plan = (budget, more = {}) => planOrthoMemory({ ...block, budget, ...more })

describe('planOrthoMemory', () => {
  it('uses every worker, all maps and all photos in memory, with memory to spare', () => {
    const { ok, plan: p } = plan(Infinity)
    expect(ok).toBe(true)
    expect(p).toMatchObject({ workers: 7, photoPrefetch: 4, photoBytes: block.photos })
    expect(p.cacheBytes).toBeGreaterThanOrEqual(block.maps)
  })

  it('stays within the budget, in smaller blocks, with fewer workers and photos in files', () => {
    for (const budget of [16 * GB, 8 * GB, 4 * GB, 2 * GB, 1 * GB]) {
      const { ok, plan: p } = plan(budget)
      expect(ok).toBe(true)
      expect(p.bytes).toBeLessThanOrEqual(budget)
    }
    const small = plan(1 * GB).plan
    expect(small.workers).toBeLessThan(plan(16 * GB).plan.workers)
    expect(small.blockSize).toBe(1024)
    expect(small.photoBytes).toBeLessThan(block.photos)
  })

  it('refuses only what the smallest plan cannot do, and says what that takes', () => {
    const { ok, needBytes } = plan(300 * MB)
    expect(ok).toBe(false)
    expect(plan(needBytes).ok).toBe(true)
    expect(plan(needBytes).plan).toMatchObject({ workers: 1, blockSize: 1024, photoPrefetch: 1 })
    expect(plan(needBytes - 1).ok).toBe(false)
  })

  // Each row adds what the plan must count: with one more worker's worth of it, less is left.
  it.each([
    ['a copy of the surface for each worker', { sharedSurface: false }, 52 * MB],
    ['the maps copied to the worker', { fixed: 118 * MB }, 100 * MB],
    ['the buffers of a decode', { decode: 300 * MB }, 100 * MB],
    ['the blocks that wait for the writer', { waiting: 4 }, 2 * 6 * 1024 * 1024],
  ])('counts %s', (_, more, bytes) => {
    const need = (o) => plan(1, o).needBytes
    expect(need(more) - need({})).toBeCloseTo(bytes, -1)
  })

  it('keeps the block side it was given when that is the smallest', () => {
    expect(plan(300 * MB, { normalBlock: 1024 }).needBytes).toBe(plan(300 * MB).needBytes)
  })
})
