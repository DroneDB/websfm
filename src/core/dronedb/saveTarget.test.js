import { describe, expect, it } from 'vitest'
import { defaultSaveTarget, freeName, quotaVerdict, savePath } from './saveTarget.js'

describe('where a project is saved', () => {
  it.each([
    ['Quarry', null, 'local_processing/Quarry', 'Quarry.websfm'],
    ['a/b: c', null, 'local_processing/a-b- c', 'a-b- c.websfm'],
    ['..', null, 'local_processing/project', 'project.websfm'],
    ['Quarry', { path: 'flights/north.websfm' }, 'flights', 'north.websfm'],
  ])('starts %s (%o) in %s', (project, link, folder, name) => {
    expect(defaultSaveTarget(project, link)).toEqual({ folder, name })
  })

  it.each([
    [' /runs/july/ ', 'north', 'runs/july/north.websfm'],
    ['', 'north.websfm', 'north.websfm'],
    ['../up', 'north', null],
    ['a//b', 'north', null],
    ['runs', 'a/b', null],
    ['runs', ' ', null],
  ])('reads the folder %j and the name %j', (folder, name, path) => {
    expect(savePath(folder, name)?.path ?? null).toBe(path)
  })

  it('numbers a name that is taken, whatever its letter case', () => {
    expect(freeName('a.websfm', ['b.websfm'])).toBe('a.websfm')
    expect(freeName('a.websfm', ['A.websfm', 'a (2).websfm'])).toBe('a (3).websfm')
  })

  it.each([
    [{ known: false }, 'unknown'],
    [null, 'unknown'],
    [{ known: true, free: null }, 'unlimited'],
    [{ known: true, free: 100 }, 'enough'],
    [{ known: true, free: 99 }, 'short'],
  ])('judges the storage %o for 100 bytes', (quota, verdict) => {
    expect(quotaVerdict(quota, 100)).toBe(verdict)
  })
})
