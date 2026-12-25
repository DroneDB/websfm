import { describe, it, expect } from 'vitest'
import { meshSidecarCrs, publishPlan, publishReason } from './publishPlan.js'

const raster = (id, kind, extra = {}) => ({
  id,
  kind,
  name: id,
  crs: 'EPSG:32633',
  width: 4,
  height: 3,
  cog: { size: 100 },
  ...extra,
})
const cloud = (id, extra = {}) => ({ id, kind: 'dense', name: id, count: 10, pos: new Float32Array(30), ...extra })
const mesh = (id, extra = {}) => ({
  id,
  kind: 'mesh',
  name: id,
  count: 2,
  nVerts: 4,
  pos: new Float32Array(12),
  ...extra,
})
const utm = { crs: 'EPSG:32633', geographic: false, metresPerUnit: 1 }

const plan = ({ clouds = [], rasterProducts = [], mainProductIds = {}, frame = utm, outdated = [] }) =>
  publishPlan({
    clouds,
    rasterProducts,
    mainProductIds,
    statusOf: (r) => ({ outdated: outdated.includes(r.id), reason: outdated.includes(r.id) ? 'why' : null }),
    frame,
  })

describe('publishPlan: which product of each kind', () => {
  const rasterProducts = [
    raster('dsm-old', 'dem', { points: 'all' }),
    raster('dtm-old', 'dem', { points: 'ground' }),
    raster('dsm-new', 'dem'), // a DEM saved without `points` holds all points
    raster('dtm-new', 'dem', { points: 'ground' }),
    raster('canopy', 'dem', { points: 'classes' }),
    raster('ortho-1', 'ortho'),
    raster('ortho-2', 'ortho'),
  ]
  it.each([
    ['the newest of each variant without a main one', {}, ['ortho-2', 'dsm-new', 'dtm-new']],
    ['the main one', { dem: 'dsm-old', ortho: 'ortho-1' }, ['ortho-1', 'dsm-old', 'dtm-new']],
    ['the main DEM decides only its own variant', { dem: 'dtm-old' }, ['ortho-2', 'dsm-new', 'dtm-old']],
    ['a main DEM of other classes is neither', { dem: 'canopy' }, ['ortho-2', 'dsm-new', 'dtm-new']],
  ])('takes %s', (_, mainProductIds, ids) => {
    expect(plan({ rasterProducts, mainProductIds }).map((i) => i.productId)).toEqual(ids)
  })

  it('takes the main dense cloud and mesh, a built one before an imported one, and skips empty ones', () => {
    const clouds = [
      cloud('built'),
      cloud('survey', { imported: true }),
      cloud('empty', { count: 0 }),
      { id: 'sparse', kind: 'sparse', points: [1] },
      mesh('m1'),
      mesh('m2'),
    ]
    expect(plan({ clouds }).map((i) => i.productId)).toEqual(['built', 'm2'])
    expect(plan({ clouds, mainProductIds: { mesh: 'm1' } }).map((i) => i.productId)).toEqual(['built', 'm1'])
  })

  it('marks an outdated product and does not select it', () => {
    const [ortho, dsm] = plan({
      rasterProducts: [raster('o', 'ortho'), raster('d', 'dem')],
      outdated: ['d'],
    })
    expect(ortho).toMatchObject({ outdated: false, selected: true })
    expect(dsm).toMatchObject({ outdated: true, outdatedReason: 'why', available: true, selected: false })
  })

  it('names the sidecar first and only with a CRS', () => {
    const textured = mesh('m', {
      uv: new Float32Array(8),
      texture: { data: new Uint8Array(5), pages: [{}, {}], groups: [] },
    })
    const files = (frame) => plan({ clouds: [textured], frame })[0].files
    expect(files(utm)).toEqual(
      ['model.geo.json', 'model.mtl', 'model_atlas0.jpg', 'model_atlas1.jpg', 'model.obj'].map(
        (f) => `websfm_model/${f}`,
      ),
    )
    expect(files({ crs: null })).not.toContain('websfm_model/model.geo.json')
  })
})

describe('publishReason', () => {
  const local = { crs: null }
  const degrees = { crs: 'EPSG:4326', geographic: true, metresPerUnit: null }
  const custom = { crs: 'CUSTOM:1', geographic: false, metresPerUnit: 1, definition: '+proj=utm +zone=33' }
  it.each([
    ['ortho', raster('o', 'ortho', { crs: 'local' }), utm, 'no-crs'],
    ['dsm', raster('d', 'dem', { crs: undefined }), utm, 'no-crs'],
    ['dtm', raster('d', 'dem', { crs: '+proj=utm +zone=33' }), utm, 'crs-not-writable'],
    ['ortho', raster('o', 'ortho', { cog: null }), utm, 'no-file'],
    ['dsm', raster('d', 'dem', { cog: undefined }), utm, null],
    ['cloud', cloud('c'), local, null],
    ['cloud', cloud('c'), degrees, null],
    ['cloud', cloud('c'), custom, 'crs-not-writable'],
    ['cloud', cloud('c', { imported: true }), utm, 'imported'],
    ['cloud', cloud('c', { pos: null, lod: {} }), utm, 'imported'],
    ['mesh', mesh('m'), local, null],
    ['mesh', mesh('m'), degrees, 'crs-geographic'],
    ['mesh', mesh('m'), custom, null],
    ['mesh', mesh('m'), { ...custom, definition: null }, 'crs-not-writable'],
    ['mesh', mesh('m', { imported: true }), utm, 'imported'],
  ])('%s: %o → %s', (kind, record, frame, reason) => {
    expect(publishReason(kind, record, frame)).toBe(reason)
  })
})

describe('meshSidecarCrs', () => {
  const feet = '+proj=tmerc +lat_0=38 +lon_0=-84 +x_0=500000 +datum=NAD83 +units=us-ft +no_defs'
  it.each([
    ['a metre EPSG code as it is', utm, 'EPSG:32633'],
    [
      'a CRS in feet as its projection in metres',
      { crs: 'EPSG:2246', metresPerUnit: 1200 / 3937, definition: feet },
      '+proj=tmerc +lat_0=38 +lon_0=-84 +x_0=500000 +datum=NAD83 +no_defs +units=m',
    ],
    [
      'nothing for a CRS in feet given as WKT',
      { crs: 'EPSG:2246', metresPerUnit: 0.3048, definition: 'PROJCS[]' },
      null,
    ],
  ])('writes %s', (_, frame, expected) => {
    expect(meshSidecarCrs(frame)).toBe(expected)
  })
})
