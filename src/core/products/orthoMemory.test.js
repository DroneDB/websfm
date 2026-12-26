import { describe, it, expect } from 'vitest'
import {
  orthoFilesBytes,
  orthoPeakBytes,
  orthoPhotoRoom,
  orthoStorageShortage,
  planOrthoMemory,
} from './orthoMemory.js'
import { orthoOverviewBytes, orthoWriterBytes } from './orthoBlocks.js'
import { createCogBuilder } from './geotiff.js'
import { ORTHO_TILE } from './rasterSize.js'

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
  shared: true,
  surface: 52 * MB,
  setup: 0,
  fixed: 0,
  preview: 16 * MB,
  marks: 2 * MB,
  sightings: 1e6,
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
    // (and each worker its copy of the labels of its groups, half a byte a cell)
    ['a copy of the surface for each worker', { shared: false }, 52 * MB + (6097 * 4801) / 2],
    ['the maps copied to the worker', { fixed: 100 * MB }, 100 * MB],
    ['the buffers of a decode', { decode: 300 * MB }, 100 * MB],
    [
      'the blocks that wait for the writer, and what it makes of them',
      { waiting: 4 },
      2 * (6 * 1024 * 1024 + orthoWriterBytes({ width: 6097, height: 4801, blockSize: 1024 })),
    ],
    ['the marks of what is read, on the page and twice at the worker', { marks: 12 * MB }, 3 * 10 * MB],
  ])('counts %s', (_, more, bytes) => {
    const need = (o) => plan(1, o).needBytes
    expect(need(more) - need({})).toBeCloseTo(bytes, -1)
  })

  it('keeps the block side it was given when that is the smallest', () => {
    expect(plan(300 * MB, { normalBlock: 1024 }).needBytes).toBe(plan(300 * MB).needBytes)
  })

  it('counts the surface twice while it is copied to shared memory', () => {
    expect(plan(1, { surface: 40 * GB }).needBytes).toBe(80 * GB)
    expect(plan(1, { surface: 40 * GB, shared: false }).needBytes).toBeLessThan(82 * GB)
    expect(plan(1, { surface: 40 * GB, split: false, most: 1 }).needBytes).toBeLessThan(42 * GB)
  })

  it('takes labels past its guess off the photos, and the rest of the photos to files', () => {
    const memory = plan(12 * GB).plan
    const { photoBytes, labelBytes, bytes } = memory
    expect(orthoPhotoRoom(memory, labelBytes)).toBe(photoBytes)
    expect(orthoPhotoRoom(memory, labelBytes + 30 * MB)).toBe(photoBytes - 30 * MB)
    expect(orthoPeakBytes(memory, block.photos, labelBytes + 30 * MB)).toBe(bytes)
    expect(orthoPeakBytes(memory, 0, labelBytes)).toBe(bytes - photoBytes)
    // (two copies of them without shared memory)
    const apart = plan(12 * GB, { shared: false }).plan
    expect(orthoPhotoRoom(apart, apart.labelBytes + 30 * MB)).toBe(apart.photoBytes - 60 * MB)
    expect(orthoFilesBytes(memory, photoBytes + 5 * MB, 0)).toBe(5 * MB)
    expect(orthoFilesBytes(memory, photoBytes, 0)).toBe(0)
  })
})

describe('the storage of the temporary files', () => {
  it('stops a run whose files do not fit, with what they need and what is free', () => {
    const free = { quota: 3 * GB, usage: 2 * GB }
    expect(orthoStorageShortage(2 * GB, free).message).toMatch(/need about 2\.0 GB .*1\.0 GB of it is free/)
    expect(orthoStorageShortage(0.9 * GB, free)).toBeNull()
    expect(orthoStorageShortage(0, { quota: 0, usage: 0 })).toBeNull()
    expect(orthoStorageShortage(2 * GB, null)).toBeNull()
  })
})

describe('orthoOverviewBytes', () => {
  it.each([2048, 1024])('is the level the writer of blocks of %i keeps whole', (blockSize) => {
    const made = []
    class Kept extends Uint8ClampedArray {
      constructor(n) {
        super(n)
        made.push(n)
      }
    }
    const [width, height] = [6097, 4801]
    const samples = [0, 1, 2, 3].map(() => ({ bits: 8, format: 1 }))
    createCogBuilder({ width, height, tileSize: ORTHO_TILE, ArrayType: Kept, samples }, { blockSize })
    expect(made).toEqual([orthoOverviewBytes({ width, height, blockSize })])
  })
})
