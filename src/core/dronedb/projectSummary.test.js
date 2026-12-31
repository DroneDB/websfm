import { describe, expect, it } from 'vitest'
import {
  buildDatasetDocument,
  photoSummary,
  projectDetail,
  readDatasetDocument,
  referencePhotos,
} from './projectSummary.js'

const DOCUMENT = buildDatasetDocument({
  projectId: 'p-1',
  org: 'acme',
  ds: 'quarry',
  path: 'work/q.websfm',
  summary: { photos: 1, megapixels: 12, detail: 'medium', photoBytes: 100 },
  references: [{ uuid: 'u-1', path: 'f1/a.jpg', hash: 'h' }],
})
const reference = (change) => ({ references: [{ ...DOCUMENT.references[0], ...change }] })

describe('readDatasetDocument', () => {
  it('reads what was written', () => {
    expect(readDatasetDocument(JSON.parse(JSON.stringify(DOCUMENT)))).toEqual({ ok: true, document: DOCUMENT })
    const document = { ...DOCUMENT, summary: { ...DOCUMENT.summary, workingMegapixels: 0.75 } }
    expect(readDatasetDocument(document)).toEqual({ ok: true, document })
  })

  it.each([
    ['newer-build', { hubBuild: DOCUMENT.hubBuild + 1 }],
    ['newer-build', { schema: DOCUMENT.schema + 1 }],
    ['invalid', { hubBuild: '1' }],
    ['invalid', { projectId: '../p' }],
    ['invalid', { org: '' }],
    ['invalid', { path: '/q.websfm' }],
    ['invalid', { summary: { photos: -1 } }],
    ['invalid', { summary: { ...DOCUMENT.summary, workingMegapixels: '1' } }],
    ['invalid', { references: null }],
    ['invalid', reference({ uuid: '../x' })],
    ['invalid', reference({ uuid: 'a/b' })],
    ['invalid', reference({ path: '../x' })],
    ['invalid', reference({ path: '/abs/a.jpg' })],
    ['invalid', reference({ path: 'a\\b.jpg' })],
    ['invalid', reference({ path: 'C:/a.jpg' })],
    ['invalid', reference({ path: 'a\u0000.jpg' })],
    ['invalid', reference({ hash: '' })],
    ['invalid', { references: [DOCUMENT.references[0], DOCUMENT.references[0]] }],
  ])('refuses as %s: %o', (code, change) => {
    expect(readDatasetDocument({ ...DOCUMENT, ...change })).toMatchObject({ ok: false, code })
  })
})

it('references the photos the dataset still holds', () => {
  const records = [
    { uuid: 'same', datasetPath: 'a.jpg', hash: 'h1' },
    { uuid: 'changed', datasetPath: 'b.jpg', hash: 'h2' },
    { uuid: 'changed-without-original', datasetPath: 'c.jpg', hash: 'h3' },
    { uuid: 'of-this-computer' },
  ]
  const uuids = (options) => referencePhotos(records, options).map((r) => r.uuid)
  expect(uuids()).toEqual(['same', 'changed', 'changed-without-original'])
  expect(
    uuids({
      datasetHashes: new Map([['a.jpg', 'h1']]),
      hasOriginal: (uuid) => uuid !== 'changed-without-original',
    }),
  ).toEqual(['same', 'changed-without-original'])
})

it.each([
  ['its depth maps', { maps: [{ uuid: 'a', width: 2000, height: 1500 }], settings: { quality: 'low' } }, 'high'],
  ['the last run without them', { maps: null, settings: { quality: 'high' } }, 'high'],
  ['a run that left it to WebSfM and chose none', { maps: [], settings: {} }, null],
  ['the working size a run was given', { settings: { quality: 'low', maxDim: 4000 } }, 'ultra'],
  ['nothing', { maps: null, settings: null }, null],
])('takes the detail of a project from %s', (_, made, detail) => {
  expect(projectDetail([{ uuid: 'a', meta: { width: 4000, height: 3000 } }], made)).toBe(detail)
})

it('sums the photos, taking the size from the record id', () => {
  const records = [
    { id: 'a.jpg-100-5', name: 'a.jpg', meta: { width: 4000, height: 3000 } },
    { id: 'b.jpg-50-5', name: 'b.jpg', meta: null },
  ]
  // The photo of unknown size counts as the largest one.
  expect(photoSummary(records, 'high')).toEqual({
    photos: 2,
    megapixels: 12,
    workingMegapixels: 6,
    detail: 'high',
    photoBytes: 150,
  })
  expect(photoSummary([records[1]])).not.toHaveProperty('workingMegapixels')
})

it('states the depth maps of the aligned photos, at the size the largest of them gives', () => {
  const records = [
    { uuid: 'large', meta: { width: 8000, height: 6000 } },
    { uuid: 'small', meta: { width: 4000, height: 3000 } },
  ]
  const working = (placed) => photoSummary(records, 'medium', placed).workingMegapixels
  expect(working(['small'])).toBe(0.75)
  expect(working([])).toBe(6)
  expect(working(null)).toBe(6)
  const maps = [{ uuid: 'small', width: 2000, height: 1500 }]
  expect(projectDetail(records, { maps, settings: null }, ['small'])).toBe('high')
})
