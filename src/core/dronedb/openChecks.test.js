import { describe, expect, it } from 'vitest'
import { exceededLimits, storageTooSmall } from './openChecks.js'

const limits = { maxGigapixels: 0.087, maxDetail: 'medium' }

describe('checks before a project is downloaded', () => {
  // 20 MP photos: at Medium a sixteenth of the pixels are worked on, at High a quarter.
  it.each([
    [{ photos: 69, megapixels: 1380, detail: 'medium' }, []],
    [{ photos: 70, megapixels: 1400, detail: 'medium' }, ['pixels']],
    // Many small photos are over no limit of their number.
    [{ photos: 500, megapixels: 1000, detail: 'medium' }, []],
    // What the file states counts: maps of unequal photos, or of the aligned ones alone.
    [{ photos: 69, megapixels: 1380, workingMegapixels: 88, detail: 'medium' }, ['pixels']],
    [{ photos: 90, megapixels: 1800, workingMegapixels: 80, detail: 'medium' }, []],
    [{ photos: 10, megapixels: 200, detail: 'high' }, ['detail']],
    [{ photos: 10, megapixels: 200, detail: null }, []],
  ])('finds what %o is over', (summary, over) => {
    expect(exceededLimits(summary, limits).map((l) => l.limit)).toEqual(over)
  })

  it.each([
    [100, { free: null, capped: false }, false],
    [100, { free: 99, capped: true }, true],
    [100, { free: 100, capped: true }, false],
    // Chromium reports about 10 GB at most, so that much says nothing.
    [2e10, { free: 1e10, capped: true }, false],
    [2e10, { free: 1e10, capped: false }, true],
  ])('%i bytes with %o: too small %s', (bytes, storage, small) => {
    expect(storageTooSmall(bytes, storage)).toBe(small)
  })
})
