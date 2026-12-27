import { describe, it, expect } from 'vitest'
import {
  describeLabelFit,
  fitOrthoLabels,
  orthoFilesBytes,
  orthoPeakBytes,
  orthoStorageShortage,
  planOrthoMemory,
} from './orthoMemory.js'
import { blockWindows, orthoOverviewBytes, orthoWindowCells, orthoWriterBytes } from './orthoBlocks.js'
import { render } from '../i18n/index.js'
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
// (a run of a label every dozen cells of the windows, which reach 224 cells past their blocks)
const labelsOf = (blockSize) => Math.ceil(orthoWindowCells({ ...block, blockSize, halo: 195, align: 32 }) / 3)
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
    // (and each worker its copy of the labels of its groups)
    ['a copy of the surface for each worker', { shared: false }, 52 * MB + labelsOf(1024)],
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

  // (once a worker: the groups of blocks are sized by the blocks alone)
  it("counts a kernel's copies at each worker, apart from the bytes of a block", () => {
    const scratch = 200 * MB
    const without = plan(Infinity).plan,
      with_ = plan(Infinity, { scratch }).plan
    expect(with_.bytes - without.bytes).toBe(with_.workers * scratch)
    expect(with_.blockBytes).toBe(without.blockBytes)
  })

  it('gives up the copies before it refuses a run that fits without them', () => {
    const scratch = 200 * MB,
      need = plan(1).needBytes
    expect(plan(need + scratch / 2, { scratch }).plan).toMatchObject({ scratch: 0 })
    expect(plan(need + 2 * scratch, { scratch }).plan).toMatchObject({ scratch })
    expect(plan(need - 1, { scratch })).toMatchObject({ ok: false, needBytes: need })
  })

  it('keeps the block side it was given when that is the smallest', () => {
    expect(plan(300 * MB, { normalBlock: 1024 }).needBytes).toBe(plan(300 * MB).needBytes)
  })

  it('counts the surface twice while it is copied to shared memory', () => {
    expect(plan(1, { surface: 40 * GB }).needBytes).toBe(80 * GB)
    expect(plan(1, { surface: 40 * GB, shared: false }).needBytes).toBeLessThan(82 * GB)
    expect(plan(1, { surface: 40 * GB, split: false, most: 1 }).needBytes).toBeLessThan(42 * GB)
  })

  it('keeps in files what is past the photos in memory', () => {
    const memory = plan(12 * GB).plan
    const { photoBytes, bytes } = memory
    expect(orthoPeakBytes(memory, block.photos)).toBe(bytes)
    expect(orthoPeakBytes(memory, 0)).toBe(bytes - photoBytes)
    expect(orthoFilesBytes(memory, photoBytes + 5 * MB)).toBe(5 * MB)
    expect(orthoFilesBytes(memory, photoBytes)).toBe(0)
  })
})

describe('fitOrthoLabels', () => {
  const memory = plan(6 * GB).plan
  const caches = memory.workers * (memory.cacheBytes - memory.least)
  const past = (bytes, m = memory, groups = 1) => fitOrthoLabels(m, m.labelBytes + bytes, groups)

  it('changes nothing for labels within the guess', () => {
    expect(past(-MB)).toBe(memory)
    expect(describeLabelFit(memory, past(0))).toBeNull()
  })

  it('takes the rest from the caches, then from the photos, then has fewer workers', () => {
    const near = (a, b) => expect(Math.abs(a - b)).toBeLessThan(10)
    const some = past(caches / 2)
    near(some.cacheBytes, memory.cacheBytes - caches / 2 / memory.workers)
    expect(some).toMatchObject({ workers: memory.workers, photoBytes: memory.photoBytes, bytes: memory.bytes })

    const more = past(caches + memory.photoBytes / 2)
    near(more.cacheBytes, memory.least)
    near(more.photoBytes, memory.photoBytes / 2)
    expect(more.workers).toBe(memory.workers)

    const most = past(caches + memory.photoBytes + 100 * MB)
    expect(most.workers).toBeLessThan(memory.workers)
    expect(most).toMatchObject({
      blockSize: memory.blockSize,
      labelBytes: memory.labelBytes + caches + memory.photoBytes + 100 * MB,
    })
    expect(describeLabelFit(memory, most)).toMatch(/was planned: .*workers \d → \d/)
    for (const p of [some, more, most]) {
      expect(p.bytes).toBeLessThanOrEqual(6 * GB)
      // (a plan is all a run needs: the one made again carries all of it too)
      expect(p).toMatchObject({ normalBlock: 2048, photoMost: block.photo, scratch: 0 })
    }
  })

  it('takes what the budget has left first', () => {
    const roomy = plan(100 * GB).plan
    expect(past(200 * MB, roomy)).toMatchObject({
      bytes: roomy.bytes + 200 * MB,
      cacheBytes: roomy.cacheBytes,
      photoBytes: roomy.photoBytes,
    })
  })

  it('leaves the caches the windows of the other blocks of a group', () => {
    const other = (memory.cacheBytes - memory.least) / 2
    const m = { ...memory, blockBytes: other }
    expect(past(caches, m, 2).cacheBytes).toBeGreaterThanOrEqual(Math.floor(memory.least + other))
  })

  it("gives up a kernel's copies where the labels leave no room for them", () => {
    const scratch = 200 * MB
    const tight = plan(plan(1).needBytes + 2 * scratch, { scratch }).plan
    // labels with which the smallest plan fits the budget without the copies, not with them
    const { asked, blockSize, labelCopies } = tight
    const none = planOrthoMemory({ ...asked, budget: 1, blockSize, labelBytes: 1, scratch: 0 }).needBytes - labelCopies
    const after = fitOrthoLabels(tight, Math.floor((asked.budget - scratch / 2 - none) / labelCopies))
    expect(after.scratch).toBe(0)
    expect(describeLabelFit(tight, after)).toMatch(/computing in JavaScript/)
  })

  it('refuses only what no plan with the same result holds, with what that takes', () => {
    const labels = 5.5 * GB
    expect(plan(6 * GB, { labelBytes: labels, blockSize: memory.blockSize }).ok).toBe(false)
    let error
    try {
      fitOrthoLabels(memory, labels)
    } catch (err) {
      error = err
    }
    expect(render(error.msg)).toMatch(
      /^Orthophoto stopped: it needs about [67]\.\d GB of memory and 6\.0 GB is available/,
    )
  })
})

describe('orthoWindowCells', () => {
  it('is the cells of the block windows', () => {
    const [W, H, B, halo, align] = [700, 300, 128, 21, 16]
    const [nbx, nby] = [Math.ceil(W / B), Math.ceil(H / B)]
    const range = new Float64Array(nbx * nby)
    const windows = blockWindows({
      ...{ B, nbx, nby, halo, align, blockLo: range, blockHi: range, metas: [] },
      geom: { width: W, height: H, gsd: 1, originX: 0, originY: 0 },
      gp: { local: () => ({ box: null }) },
    })
    const cells = windows.reduce((n, b) => n + b.ew * b.eh, 0)
    expect(orthoWindowCells({ width: W, height: H, blockSize: B, halo, align })).toBe(cells)
  })
})

describe('the storage of the temporary files', () => {
  it('stops a run whose files do not fit, with what they need and what is free', () => {
    const free = { quota: 3 * GB, usage: 2 * GB }
    expect(render(orthoStorageShortage(2 * GB, free).msg)).toMatch(/need about 2\.0 GB .*1\.0 GB of it is free/)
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
