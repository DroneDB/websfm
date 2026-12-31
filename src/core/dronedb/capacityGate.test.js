import { describe, expect, it } from 'vitest'
import { askedDepthScale, capacityCheck, DETAIL_SCALE, depthMapScale, mapPixels } from './capacityGate.js'
import { fitDepthQuality } from '../dense/depthMap.js'
import { workingPixels } from '../dense/memBudget.js'
import { createRunEstimate } from './capacityGateEstimate.js'

const photos = (n, mp) => Array.from({ length: n }, (_, i) => ({ uuid: `p${i}`, width: mp * 1000, height: 1000 }))
const PC8 = { maxGigapixels: 0.087, maxDetail: 'medium' }
const PC16 = { maxGigapixels: 0.273, maxDetail: 'medium' }
const PC32 = { maxGigapixels: 2.58, maxDetail: 'high' }

describe('whether a step fits the computer', () => {
  // [limits, photos, MP, step, detail, result, the detail offered]
  it.each([
    [PC8, 60, 20, 'depth', 'medium', null],
    [PC8, 60, 20, 'depth', 'high', 'gigapixels', 'medium'],
    [PC8, 75, 20, 'depth', 'medium', 'gigapixels', 'low'],
    [PC8, 279, 20, 'depth', 'medium', 'gigapixels', null],
    [PC16, 218, 20, 'depth', 'medium', null],
    [PC16, 219, 20, 'depth', 'medium', 'gigapixels', 'low'],
    // Fits by its gigapixels, but the computer takes no such detail; the offer respects it too.
    [PC16, 54, 20, 'depth', 'high', 'detail', 'medium'],
    [PC32, 10, 20, 'depth', 'ultra', 'detail', 'high'],
    [PC16, 5, 20, 'depth', 'ultra', 'detail', 'medium'],
    [PC16, 55, 20, 'depth', 'high', 'gigapixels', 'medium'],
    // Small photos are limited by their pixels alone, not by their number.
    [PC16, 364, 12, 'depth', 'medium', null],
    [PC16, 365, 12, 'depth', 'medium', 'gigapixels', 'low'],
    [PC32, 516, 20, 'depth', 'high', null],
    [PC32, 517, 20, 'depth', 'high', 'gigapixels', 'medium'],
    [PC32, 861, 48, 'depth', 'medium', 'gigapixels', 'low'],
    [PC32, 3000, 12, 'dense', 'medium', null],
    // A project opened although it is too large: the later steps take the maps' detail.
    [PC8, 60, 20, 'ortho', 'high', 'gigapixels', 'medium'],
    [PC8, 60, 20, 'mesh', 'medium', null],
    // The alignment is refused only for photos that not even Low detail would take.
    [PC8, 115, 48, 'sparse', 'ultra', null],
    [PC8, 117, 48, 'detect', 'low', 'size', null],
    // No detail fits.
    [PC8, 70, 100, 'dem', 'low', 'gigapixels', null],
    [null, 5000, 100, 'depth', 'ultra', null],
  ])('%o: %i photos of %i MP, %s at %s', (limits, n, mp, step, detail, reason, suggested) => {
    const verdict = capacityCheck({ step, limits, photos: photos(n, mp), scale: DETAIL_SCALE[detail] })
    expect(verdict?.reason ?? null).toBe(reason)
    if (suggested !== undefined) expect(verdict).toMatchObject({ detail, suggestedDetail: suggested })
  })

  it('counts a photo without a size as the largest known one', () => {
    const list = [...photos(10, 20), ...Array.from({ length: 60 }, () => ({}))]
    const verdict = capacityCheck({ step: 'depth', limits: PC8, photos: list, scale: DETAIL_SCALE.medium })
    expect(verdict.gigapixels).toBeCloseTo((70 * 20e6) / 16 / 1e9, 9)
  })

  // A map's long side is at most a quarter of the longest photo's at Medium.
  it('counts the maps of a smaller camera at the size they get', () => {
    const big = { uuid: 'big', width: 8000, height: 6000 }
    const small = { uuid: 'small', width: 4000, height: 3000 }
    expect(mapPixels([big, small], DETAIL_SCALE.medium)).toBe(2 * 3e6)
    const map = { width: 2000, height: 1500 }
    const maps = [{ uuid: 'small', ...map }]
    expect(depthMapScale(maps, [big, small])).toBe(DETAIL_SCALE.medium)
    expect(depthMapScale(maps, [small])).toBe(DETAIL_SCALE.high)
  })

  it.each([
    ['low', [[5472, 3648]]],
    ['medium', [[2736, 1824]]],
    [
      'high',
      [
        [8000, 6000],
        [4000, 3000],
        [3000, 4000],
      ],
    ],
  ])('counts at %s the pixels Depth Maps plans for the same photos', (quality, sides) => {
    const sizes = sides.map(([width, height]) => ({ width, height }))
    const { maxDim } = fitDepthQuality({ quality, sizes, budget: Infinity })
    const planned = sizes.reduce((sum, s) => sum + workingPixels(s.width, s.height, maxDim), 0)
    expect(mapPixels(sizes, askedDepthScale({ quality }, sizes)) / planned).toBeCloseTo(1, 2)
  })

  it('reads the detail of the depth maps from their sizes, and of a run from its settings', () => {
    const list = [{ uuid: 'a', width: 5471, height: 3647 }]
    expect(depthMapScale([{ uuid: 'a', width: 2736, height: 1824 }], list)).toBe(DETAIL_SCALE.high)
    // Maps the memory budget made smaller than a detail count as they are.
    expect(depthMapScale([{ uuid: 'a', width: 2000, height: 1333 }], list)).toBeCloseTo(0.1336, 3)
    expect(depthMapScale([], list)).toBeNull()
    expect(askedDepthScale({ quality: 'high' }, list)).toBe(DETAIL_SCALE.high)
    expect(askedDepthScale({ quality: 'low', maxDim: 5471 }, list)).toBe(1)
  })
})

describe('the time left to the orthophoto', () => {
  const at = (s) => s * 1000

  it('says nothing before a depth map is done, then follows the measured speed', () => {
    const estimate = createRunEstimate()
    estimate.start('dem', { key: 'p', now: 0 })
    expect(estimate.report({ done: 0, fraction: 0, now: 0 })).toBeNull()
    estimate.start('depth', { key: 'p', scale: DETAIL_SCALE.medium, now: 0 })
    // The first progress comes after the workers started; the speed counts from there.
    expect(estimate.report({ done: 0.1, fraction: 0.001, now: at(20) })).toBeNull()
    // A tenth of the run in 10 s more: 100 s of depth maps in all, 90 left.
    const left = estimate.report({ done: 7, fraction: 0.101, now: at(30) })
    expect(left).toBeCloseTo(0.899 * 100 + (0.22 + 0.04 + 0.9) * 100, 6)
    estimate.finish({ ok: true })

    estimate.start('dense', { key: 'p', now: at(200) })
    expect(estimate.report({ done: 0, fraction: 0, now: at(202) })).toBeCloseTo(20 + 94, 6)
    estimate.finish({ ok: true })
    estimate.start('ortho', { key: 'other project', now: at(300) })
    expect(estimate.report({ done: 0, fraction: 0, now: at(300) })).toBeNull()
  })

  it('takes no speed from a depth run that only fills the kept maps', () => {
    const estimate = createRunEstimate()
    estimate.start('depth', { key: 'p', scale: DETAIL_SCALE.medium, now: 0 })
    estimate.report({ done: 1, fraction: 0.1, phase: 'fill', now: at(1) })
    expect(estimate.report({ done: 5, fraction: 0.9, phase: 'fill', now: at(2) })).toBeNull()
    estimate.finish({ ok: true })
    estimate.start('dense', { key: 'p', now: at(3) })
    expect(estimate.report({ done: 0, fraction: 0, now: at(3) })).toBeNull()
  })

  it('keeps no speed of a depth run that stopped', () => {
    const estimate = createRunEstimate()
    estimate.start('depth', { key: 'p', scale: DETAIL_SCALE.medium, now: 0 })
    estimate.report({ done: 0.1, fraction: 0.01, now: at(1) })
    estimate.report({ done: 5, fraction: 0.5, now: at(10) })
    estimate.finish({ ok: false })
    estimate.start('dense', { key: 'p', now: at(20) })
    expect(estimate.report({ done: 0, fraction: 0, now: at(20) })).toBeNull()
  })
})
