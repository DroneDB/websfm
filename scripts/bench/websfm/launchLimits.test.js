import { describe, expect, it } from 'vitest'
import { checkLaunchStep, readLaunchLimits } from './launchLimits.js'

const limits = { memBudgetGb: 5, maxGigapixels: 0.087, detail: 'medium', meshQuality: 'low', maxDetail: 'medium' }
const GiB = 1024 ** 3

describe('a run with the limits of a launch', () => {
  it.each([
    ['a budget of its own beside them', { launchLimits: limits, memBudgetGb: 5 }, true, /memBudgetGb/],
    ['a field that is missing', { launchLimits: { ...limits, detail: undefined } }, true, /missing: detail/],
    ['a field it does not know', { launchLimits: { ...limits, maxPhotos: 5 } }, true, /unknown: maxPhotos/],
    ['a project that is there already', { launchLimits: limits }, false, /makes its project/],
  ])('is refused with %s', (_, config, newProject, error) => {
    expect(() => readLaunchLimits(config, { newProject })).toThrow(error)
  })

  it('is one only with the key', () => {
    expect(readLaunchLimits({ memBudgetGb: 5 }, { newProject: false })).toBeNull()
    expect(readLaunchLimits({ launchLimits: limits }, { newProject: true })).toEqual(limits)
  })

  it.each([
    [5, 2],
    [10, 4],
    [24, 16],
  ])('gives a step of a tab with %i GB %i GiB, and stops with any other', (memBudgetGb, stepGiB) => {
    expect(checkLaunchStep({ memBudgetGb }, stepGiB * GiB)).toContain(`${stepGiB} GiB a step`)
    expect(() => checkLaunchStep({ memBudgetGb }, (stepGiB + 1) * GiB)).toThrow(/a launch with/)
  })
})
