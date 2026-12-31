import { describe, it, expect } from 'vitest'
import { launchStorageKey, readLaunchRecord } from './launchRecord.js'

const ID = '6f1c2a9e-3b4d-4c5e-8f60-112233445566'
const NOW = Date.parse('2026-12-24T20:05:00Z')
const photo = { path: 'flight-1/DJI_0001.JPG', hash: 'abc', size: 8123456, width: 5472, height: 3648 }
const limits = {
  memBudgetGb: 2,
  maxGigapixels: 0.087,
  detail: 'medium',
  meshQuality: 'low',
  maxDetail: 'medium',
}
const record = {
  version: 1,
  createdAt: '2026-12-24T20:00:00Z',
  userId: 'u-1',
  org: 'acme',
  ds: 'quarry',
  folder: 'flight-1',
  photos: [photo],
  gcpFile: 'flight-1/gcp_list.txt',
  project: null,
  limits,
}
const project = { ...record, photos: [], project: 'flight-1/a.websfm', limits: { ...limits, detail: null } }

const read = (raw, id = ID) =>
  readLaunchRecord(id, { getItem: (key) => (key === `websfm.launch.${ID}` ? raw : null), now: () => NOW })
const readChanged = (change, base = record) => read(JSON.stringify({ ...base, ...change }))

describe('launch record', () => {
  it('gives the record, without what it does not know', () => {
    expect(readChanged({ token: 'secret', limits: { ...limits, maxPhotos: 77 } })).toEqual({ ok: true, record })
    expect(readChanged({}, project)).toEqual({ ok: true, record: project })
  })

  it.each([
    ['at the root without a GCP file', { folder: '', gcpFile: undefined }],
    ['with a photo of unknown size', { photos: [{ ...photo, width: null, height: undefined }] }],
    ['with a name that only looks like climbing', { photos: [{ ...photo, path: 'a..b/..c.jpg' }] }],
    ['just inside the age limit', { createdAt: '2026-12-24T19:55:00Z' }],
    ['whose detail is automatic', { limits: { ...limits, detail: 'auto' } }],
    ['written a few seconds ahead', { createdAt: '2026-12-24T20:05:30Z' }],
    ['with a limit of no pixels', { limits: { ...limits, maxGigapixels: 0 } }],
  ])('accepts one %s', (_name, change) => {
    expect(readChanged(change).ok).toBe(true)
  })

  it.each([
    ['too old', { createdAt: '2026-12-24T19:54:59Z' }, 'expired'],
    ['from the future', { createdAt: '2026-12-24T20:07:00Z' }, 'invalid', 'createdAt'],
    ['without a date', { createdAt: 12 }, 'invalid', 'createdAt'],
    ['of a newer version', { version: 2, photos: 'other' }, 'version'],
    ['without a version', { version: '1' }, 'invalid', 'version'],
    ['without a user', { userId: '' }, 'invalid', 'userId'],
    ['with a slash in the organization', { org: 'a/b' }, 'invalid', 'org'],
    ['with a climbing dataset', { ds: '..' }, 'invalid', 'ds'],
    ['with a rooted folder', { folder: '/flight' }, 'invalid', 'folder'],
    ['with a folder that climbs', { folder: 'a/../b' }, 'invalid', 'folder'],
    ['with a backslash', { photos: [{ ...photo, path: 'a\\b.jpg' }] }, 'invalid', 'photos'],
    ['with a control character', { photos: [{ ...photo, path: 'a\u0007.jpg' }] }, 'invalid', 'photos'],
    ['with a negative size', { photos: [{ ...photo, size: -1 }] }, 'invalid', 'photos'],
    ['with a text width', { photos: [{ ...photo, width: '5472' }] }, 'invalid', 'photos'],
    ['with a photo twice', { photos: [photo, photo] }, 'invalid', 'photos'],
    ['with neither photos nor a project', { photos: [] }, 'invalid', 'photos'],
    ['with both photos and a project', { project: 'a.websfm' }, 'invalid', 'photos'],
    ['with a project of another kind', { project: 'a.zip', photos: [] }, 'invalid', 'project'],
    ['with a climbing GCP file', { gcpFile: '../gcp_list.txt' }, 'invalid', 'gcpFile'],
    ['without limits', { limits: null }, 'invalid', 'limits'],
    ['with no memory budget', { limits: { ...limits, memBudgetGb: 0 } }, 'invalid', 'limits'],
    ['with no limit of pixels', { limits: { ...limits, maxGigapixels: undefined } }, 'invalid', 'limits'],
    ['with an unknown detail', { limits: { ...limits, detail: 'best' } }, 'invalid', 'limits'],
    ['with an unknown highest detail', { limits: { ...limits, maxDetail: 'best' } }, 'invalid', 'limits'],
    ['with an automatic highest detail', { limits: { ...limits, maxDetail: 'auto' } }, 'invalid', 'limits'],
    ['with an unknown mesh quality', { limits: { ...limits, meshQuality: 1 } }, 'invalid', 'limits'],
  ])('refuses one %s', (_name, change, reason, field) => {
    expect(readChanged(change)).toEqual({ ok: false, reason, ...(field && { field }) })
  })

  it.each([
    ['nothing stored', null, ID, 'missing'],
    ['an id that is not a UUID', JSON.stringify(record), '../x', 'missing'],
    ['text that is not JSON', '{', ID, 'invalid'],
    ['a list', '[]', ID, 'invalid'],
  ])('refuses %s', (_name, raw, id, reason) => {
    expect(read(raw, id)).toMatchObject({ ok: false, reason })
  })

  it('has a storage key only for a UUID', () => {
    expect(launchStorageKey(ID)).toBe(`websfm.launch.${ID}`)
    expect(launchStorageKey(undefined)).toBe(null)
  })
})
