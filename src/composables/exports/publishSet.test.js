import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, it, expect, vi } from 'vitest'
import { fromArrayBuffer } from 'geotiff'

import init from '../../wasm/lazcodec/lazcodec.js'
import { makeLazCodec } from '../../workers/ops/laz.js'
import { makeExportOps } from '../../workers/ops/export.js'
import { parseLaz } from '../../core/io/laz.js'
import { readLasHeader } from '../../core/io/las.js'

// geotiff.js reads a Blob through FileReader (a browser API, absent in Node), which the
// worker op does with a stored raster.
globalThis.FileReader ??= class {
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((result) => {
      this.result = result
      this.onload?.({ target: this })
      this.onloadend?.({ target: this })
    })
  }
}

// The compute worker's export ops, run in place: what a producer's Blobs hold is what the
// writers put there.
let codec, ops
const emit = () => {}
vi.mock('../../workers/computeClient.js', () => ({
  exportCloudFile: async (input) => (await ops.exportCloud([input], { emit })).result,
  exportMeshFile: async (input) => (await ops.exportMesh([input], { emit })).result,
  warpRaster: async (input) => (await ops.warpRaster([input], { emit })).result,
  releaseIdleWorkers: () => true,
}))
// Every cloud here has its arrays.
vi.mock('../../stores/useReconstructionStore.js', () => ({
  useReconstructionStore: () => ({ withCloudPoints: (_, use) => use((cloud) => cloud) }),
}))

const { listPublishable, produceProduct } = await import('./publishSet.js')
const { ensureProjection } = await import('../../core/crs.js')
const { createCogBuilder, geoKeysForEpsg } = await import('../../core/products/geotiff.js')

// Kentucky North in US survey feet, registered here so no test reaches epsg.io.
const FEET = 'EPSG:2246'
const FEET_DEF =
  '+proj=lcc +lat_0=37.5 +lon_0=-84.25 +lat_1=37.9666666666667 +lat_2=38.9666666666667 ' +
  '+x_0=500000.0001016 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=us-ft +no_defs'

beforeAll(async () => {
  const wasm = new URL('../../wasm/lazcodec/lazcodec_bg.wasm', import.meta.url)
  await init({ module_or_path: await readFile(fileURLToPath(wasm)) })
  codec = makeLazCodec()
  ops = makeExportOps({ lazCodec: codec })
  await ensureProjection(FEET, { def: FEET_DEF })
})

const IDENTITY = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const ORIGIN = [500000, 4649776, 100]

// A project whose model frame is the CRS moved by ORIGIN; `crs` null: no georeference.
function project({ crs = 'EPSG:32633' } = {}) {
  const dense = {
    id: 'dense',
    kind: 'dense',
    name: 'Dense cloud',
    count: 3,
    pos: new Float32Array([0, 0, 0, 10, 0, 1.5, 0, 20, 3]),
    col: new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]),
    attributes: { classification: new Uint8Array([2, 6, 5]) },
  }
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
  const mesh = {
    id: 'mesh',
    kind: 'mesh',
    name: 'Mesh',
    nVerts: 3,
    count: 1,
    pos: new Float32Array([0.25, 0.125, 0.5, 10.25, 0.125, 1.5, 0.25, 20.125, 3.5]),
    idx: new Uint32Array([0, 1, 2]),
    uv: new Float32Array([0.1, 0.1, 0.9, 0.1, 0.1, 0.9]),
    texture: {
      data: jpeg,
      pages: [{ width: 4, height: 4, offset: 0, length: 4, type: 'image/jpeg' }],
      groups: [{ page: 0, start: 0, count: 1 }],
    },
  }
  const dem = {
    id: 'dem',
    kind: 'dem',
    name: 'DEM',
    points: 'all',
    crs: crs ?? 'local',
    unit: 'm',
    width: 2,
    height: 2,
    gsd: 0.5,
    originX: ORIGIN[0],
    originY: ORIGIN[1],
    data: new Float32Array([101, NaN, 103, 104]),
    mask: new Uint8Array([1, 0, 1, 1]),
    verticalDatum: 'geoid:EGM96',
  }
  const cog = new Blob(['the stored orthophoto'])
  return {
    clouds: [dense, mesh],
    rasterProducts: [dem, { id: 'ortho', kind: 'ortho', name: 'Orthophoto', crs: dem.crs, cog }],
    mainProductIds: {},
    productStatus: () => ({ outdated: false, reason: null }),
    effectiveFrameSpec: async () =>
      crs
        ? {
            source: 'georef',
            crs,
            unit: 'm',
            frameSpec: { scale: 1, R: IDENTITY, t: ORIGIN },
            verticalDatum: 'unknown',
          }
        : { source: null, frameSpec: null, unit: 'model', crs: 'local' },
  }
}

const log = () => {}
const produce = async (recon, kind, options = {}) => {
  const item = (await listPublishable({ recon })).find((i) => i.kind === kind)
  const files = await produceProduct(item, { recon, log, ...options })
  expect(files.map((f) => f.path)).toEqual(item.files)
  return files
}
const textOf = (files, name) => files.find((f) => f.path.endsWith(name)).blob.text()
const vertices = (obj) =>
  obj
    .split('\n')
    .filter((l) => l.startsWith('v '))
    .map((l) => l.slice(2).split(' '))

describe('produceProduct', () => {
  // A DEM past one plane: its record holds the stored COG (NaN = nodata) and an overview.
  async function tiled(dem) {
    const builder = createCogBuilder(
      {
        width: 2,
        height: 2,
        ArrayType: Float32Array,
        samples: [{ bits: 32, format: 3 }],
        photometric: 1,
        gdalNoData: 'nan',
        pixelScale: [dem.gsd, dem.gsd, 0],
        tiepoint: [0, 0, 0, dem.originX, dem.originY, 0],
        geoKeys: geoKeysForEpsg(32633, false),
      },
      {},
    )
    await builder.addBlock({ col0: 0, row0: 0, width: 2, height: 2, data: dem.data })
    const cog = new Blob((await builder.finish()).parts)
    return { ...dem, cog, fullWidth: 2, fullHeight: 2, fullGsd: dem.gsd, data: new Float32Array([0]), width: 1 }
  }

  it.each([
    ['held as a plane', (dem) => dem],
    ['stored as a tiled file', tiled],
  ])('writes a DSM %s as Float32 with a numeric no-data value and its CRS', async (_, stored) => {
    const recon = project()
    recon.rasterProducts[0] = await stored(recon.rasterProducts[0])
    const [{ blob }] = await produce(recon, 'dsm')
    const image = await (await fromArrayBuffer(await blob.arrayBuffer())).getImage()
    expect(image.getGDALNoData()).toBe(-9999)
    expect(image.getGeoKeys()).toMatchObject({ ProjectedCSTypeGeoKey: 32633, VerticalCSTypeGeoKey: 5773 })
    expect(image.getOrigin().slice(0, 2)).toEqual([ORIGIN[0], ORIGIN[1]])
    expect(image.getResolution()[0]).toBe(0.5)
    const [band] = await image.readRasters()
    expect(band).toBeInstanceOf(Float32Array)
    expect([...band]).toEqual([101, -9999, 103, 104])
  })

  it('hands out the stored orthophoto', async () => {
    const recon = project()
    const [{ blob }] = await produce(recon, 'ortho')
    expect(blob).toBe(recon.rasterProducts[1].cog)
  })

  it('writes the point cloud as LAZ with colour, classes, coordinates and CRS', async () => {
    const [{ blob }] = await produce(project(), 'cloud')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const header = readLasHeader(bytes)
    expect(header.isLaz).toBe(true)
    const geoKeys = header.vlrs.find((v) => v.recordId === 34735)
    expect([...new Uint16Array(geoKeys.data.slice().buffer)]).toContain(32633)
    const back = parseLaz(bytes, { decompress: codec.decompress })
    expect([...back.attributes.classification]).toEqual([2, 6, 5])
    expect(back.col).toBeTruthy()
    expect(back.pos[3] + (back.origin?.[0] ?? 0)).toBeCloseTo(ORIGIN[0] + 10, 3)
    expect(back.pos[4] + (back.origin?.[1] ?? 0)).toBeCloseTo(ORIGIN[1], 3)
  })

  it.each([
    ['a CRS in metres', 'EPSG:32633', 1],
    ['a CRS in US feet', FEET, 1200 / 3937],
  ])('writes a mesh in %s relative to a whole-metre offset', async (_, crs, unit) => {
    const files = await produce(project({ crs }), 'mesh')
    const sidecar = JSON.parse(await textOf(files, 'model.geo.json'))
    expect(sidecar.offset.every(Number.isInteger)).toBe(true)
    if (unit === 1) expect(sidecar.crs).toBe('EPSG:32633')
    else expect(sidecar.crs).toMatch(/^\+proj=.* \+units=m$/)

    const obj = await textOf(files, 'model.obj')
    const read = vertices(obj)
    expect(read.every((v) => v.every((c) => /^-?\d+\.\d{4}$/.test(c) && Math.abs(c) < 100))).toBe(true)
    // Offset plus coordinate is the vertex in metres, to the last decimal written.
    const source = [10.25, 0.125, 1.5]
    source.forEach((v, k) => expect(sidecar.offset[k] + Number(read[1][k])).toBeCloseTo((ORIGIN[k] + v) * unit, 3))

    // The .obj and the .mtl name the files published beside them.
    expect(obj).toMatch(/^mtllib model\.mtl$/m)
    expect(await textOf(files, 'model.mtl')).toMatch(/^map_Kd model_atlas0\.jpg$/m)
    expect(files.at(-1).path).toBe('websfm_model/model.obj')
  })

  it.each([
    ['textured', (mesh) => mesh, ['model.mtl', 'model_atlas0.jpg', 'model.obj']],
    ['plain', ({ uv: _uv, texture: _texture, ...mesh }) => mesh, ['model.obj']],
  ])('publishes a %s mesh without a CRS where the point cloud is, with no sidecar', async (_, change, names) => {
    const recon = project({ crs: null })
    recon.clouds[1] = change(recon.clouds[1])
    const files = await produce(recon, 'mesh')
    expect(files.map((f) => f.path)).toEqual(names.map((n) => `websfm_model/${n}`))
    // Model and cloud share a frame: the mesh keeps its coordinates, as the cloud does.
    expect(vertices(await textOf(files, 'model.obj')).map((v) => v.map(Number))).toEqual([
      [0.25, 0.125, 0.5],
      [10.25, 0.125, 1.5],
      [0.25, 20.125, 3.5],
    ])
    const [{ blob }] = await produce(recon, 'cloud')
    const cloud = parseLaz(new Uint8Array(await blob.arrayBuffer()), { decompress: codec.decompress })
    expect(cloud.pos[3] + (cloud.origin?.[0] ?? 0)).toBeCloseTo(10, 3)
  })

  it('publishes no raster without a CRS', async () => {
    const recon = project({ crs: null })
    const rasters = (await listPublishable({ recon })).filter((i) => i.kind === 'dsm' || i.kind === 'ortho')
    expect(rasters.map((i) => [i.available, i.reason])).toEqual([
      [false, 'no-crs'],
      [false, 'no-crs'],
    ])
  })

  it('refuses a product that was removed since it was listed', async () => {
    const recon = project()
    await expect(produceProduct({ kind: 'dsm', productId: 'gone' }, { recon, log })).rejects.toMatchObject({
      code: 'removed',
    })
  })

  it('rejects with an AbortError when cancelled, before or during the writing', async () => {
    const recon = project()
    const before = new AbortController()
    before.abort()
    await expect(produce(recon, 'cloud', { signal: before.signal })).rejects.toMatchObject({ name: 'AbortError' })
    // A job that never ends: the caller is released all the same.
    recon.effectiveFrameSpec = () => new Promise(() => {})
    const during = new AbortController()
    const run = produceProduct({ kind: 'mesh', productId: 'mesh' }, { recon, log, signal: during.signal })
    during.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  })
})
