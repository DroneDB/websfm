import { describe, it, expect } from 'vitest'
import { freeProjectName, hasUnsavedChanges, importGroups, photosWithoutPixels } from './launchRules.js'

const sizes = (groups) => groups.map((group) => group.map((p) => p.size))
const photos = (...list) => list.map((size) => ({ size }))

describe('importGroups', () => {
  it.each([
    ['by count', [1, 1, 1, 1, 1], [[1, 1], [1, 1], [1]]],
    ['by bytes, keeping the order', [6, 5, 4, 1], [[6], [5, 4], [1]]],
    ['with a photo larger than a group alone', [2, 40, 2], [[2], [40], [2]]],
    ['of nothing', [], []],
  ])('cuts %s', (_, list, expected) => {
    expect(sizes(importGroups(photos(...list), { photos: 2, bytes: 10 }))).toEqual(expected)
  })
})

describe('freeProjectName', () => {
  it('numbers a taken name', () => {
    expect(freeProjectName('flight', ['other'])).toBe('flight')
    expect(freeProjectName('flight', ['flight', 'flight (2)'])).toBe('flight (3)')
  })
})

describe('hasUnsavedChanges', () => {
  const entry = (dataset, revision = 'r2') => ({ dataset, revision })
  it.each([
    ['a project of no dataset', { revision: 'r2' }, false],
    ['never saved, as its photos left it', entry({ baseRevision: 'r2' }), false],
    ['never saved, with work since', entry({ baseRevision: 'r1' }), true],
    ['of a launch, photos still to come', entry({ launchId: 'l' }), false],
    ['a copy that was never saved', entry({}), true],
    ['saved and unchanged', entry({ savedHash: 'h', savedRevision: 'r2' }), false],
    ['changed since the save', entry({ savedHash: 'h', savedRevision: 'r1' }), true],
    ['refused by the dataset', entry({ savedHash: 'h', savedRevision: 'r2', conflict: true }), true],
  ])('%s', (_, project, expected) => {
    expect(hasUnsavedChanges(project)).toBe(expected)
  })
})

describe('photosWithoutPixels', () => {
  const images = [
    { uuid: 'a', sourceMissing: true },
    { uuid: 'b', sourceMissing: true, enabled: false },
    { uuid: 'c', sourceMissing: false },
    { uuid: 'd', sourceMissing: true },
  ]
  it('counts the enabled photos of the model, or all while there is none', () => {
    expect(
      photosWithoutPixels(images, new Map([['a'], ['b'], ['c']].map(([k]) => [k, {}]))).map((i) => i.uuid),
    ).toEqual(['a'])
    expect(photosWithoutPixels(images).map((i) => i.uuid)).toEqual(['a', 'd'])
  })
})
