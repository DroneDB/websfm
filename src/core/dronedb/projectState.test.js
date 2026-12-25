import { describe, expect, it } from 'vitest'
import { datasetOpenAction, noteRevision, projectState, revisionOf } from './projectState.js'

const link = { savedHash: 'h', savedRevision: 'r' }

describe('the state of a local project', () => {
  it.each([
    [null, 'r', 'notSaved', 'ask'],
    [{ org: 'o' }, 'r', 'notSaved', 'ask'],
    [link, 'r', 'saved', 'open'],
    [link, 'r2', 'changed', 'ask'],
    [{ ...link, conflict: true }, 'r', 'conflict', 'ask'],
  ])('%o at %s is %s', (dataset, revision, state, action) => {
    expect(projectState(dataset, revision)).toBe(state)
    expect(datasetOpenAction(dataset, revision, 'h')).toBe(action)
  })

  it('a saved copy is replaced when the entry changed', () => {
    expect(datasetOpenAction(link, 'r', 'other')).toBe('replace')
  })
})

describe('revisionOf', () => {
  const doc = {
    name: 'n',
    lastModified: 'a',
    imageGroups: [{ id: 'g', name: 'G', collapsed: false }],
    images: [{ uuid: 'u', kpStatus: 'idle', detector: null, hasDepth: true }],
  }
  const look = (project, extra = []) =>
    revisionOf([{ relPath: 'project.json', text: JSON.stringify(project), lastModified: 1 }, ...extra])
  const marker = async (...args) => (await look(...args)).revision
  const file = (relPath, lastModified = 1) => ({ relPath, size: 3, lastModified })

  it('ignores what opening and saving a project moves', async () => {
    const opened = {
      images: [{ detector: 'sift', descDim: 128, kpStatus: 'idle', uuid: 'u', note: null, hasDepth: false }],
      imageGroups: [{ id: 'g', name: 'G', collapsed: true }],
      name: 'n',
      lastModified: 'b',
      newestAppVersion: '9',
    }
    const extra = [file('internal/log.ndjson'), file('preview.jpg'), file('lod/c.lod'), file('images/u')]
    expect(await marker(opened, extra)).toBe(await marker(doc))
  })

  it.each([
    ['a name', { ...doc, name: 'other' }, []],
    ['a disabled photo', { ...doc, images: [{ ...doc.images[0], enabled: false }] }, []],
    ['a new file', doc, [file('keypoints/u.bin')]],
  ])('changes with %s', async (_what, project, extra) => {
    expect(await marker(project, extra)).not.toBe(await marker(doc))
  })

  it('changes when a file is written again', async () => {
    expect(await marker(doc, [file('masks/u.png', 1)])).not.toBe(await marker(doc, [file('masks/u.png', 2)]))
  })

  it('gives the time of the last change, which saving the same content again does not move', async () => {
    const entry = {}
    const at = (ms) => new Date(ms).toISOString()
    // The log and the photos are written without a change of the project.
    const extra = [file('masks/u.png', 5000), file('internal/log.ndjson', 9000), file('images/u', 9000)]
    expect(noteRevision(entry, await look(doc, extra))).toBe(true)
    expect(entry.changedAt).toBe(at(5000))
    expect(noteRevision(entry, await look(doc, [...extra, file('preview.jpg', 9500)]))).toBe(false)
    const again = { relPath: 'data/gcps.json', text: '{"gcps":[1]}', lastModified: 7000 }
    noteRevision(entry, await look(doc, [...extra, again]))
    expect(entry.changedAt).toBe(at(7000))
    noteRevision(entry, await look(doc, [...extra, { ...again, lastModified: 8000 }]))
    expect(entry.changedAt).toBe(at(7000))
  })
})
