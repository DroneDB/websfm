import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cloudPart } from '../../../tests/bench/cloudPart.js'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { depthFileName, exportsAfter, meshPly, writeExport, writeProjectCloud } from './exports.mjs'
import { applyPhotoVariant } from './variant.js'
import { parsePly } from '../../../src/core/io/ply.js'

describe('meshPly', () => {
  it("is read back by the app's own PLY reader, at double precision", () => {
    const pos = Float64Array.from([500000.001, 4600000.002, 10, 500001, 4600000, 11, 500000, 4600001, 12])
    const idx = Uint32Array.from([0, 1, 2])
    const bytes = (a) => Buffer.from(a.buffer)
    const mesh = parsePly(new Uint8Array(meshPly(bytes(pos), bytes(idx), 'EPSG:32617')))
    expect(Array.from(mesh.pos)).toEqual(Array.from(pos))
    expect(Array.from(mesh.idx)).toEqual([0, 1, 2])
  })
})

describe('depthFileName', () => {
  it('keeps two photos apart', () => {
    expect(depthFileName('a b.jpg')).not.toBe(depthFileName('a_b.jpg'))
    expect(depthFileName('x/y.jpg')).not.toContain('/')
  })
})

// The bench page as the runner sees it: its functions run here.
const pageOf = (bench) => {
  vi.stubGlobal('window', { bench })
  return { evaluate: async (f, arg) => f(arg) }
}

describe('the exports for scoring', () => {
  it('write the cameras again once a later stage has placed them', async () => {
    const prefix = join(tempDir('cameras-'), 'out')
    let georef = null
    const page = pageOf({ cameraData: () => JSON.stringify({ georef, cameras: {} }) })
    for (const stage of ['recon', 'depth', 'georef']) {
      if (stage === 'georef') georef = { crs: 'EPSG:32617' }
      for (const key of exportsAfter({ exportCameras: true, exportPairs: 'false' }, stage))
        await writeExport(page, key, prefix)
    }
    expect(JSON.parse(readFileSync(`${prefix}.cameras.json`, 'utf8')).georef).toEqual({ crs: 'EPSG:32617' })
  })

  it.each([
    ['has no file', () => null],
    ['cannot be read', () => Promise.reject(new Error('Corrupt depth map b'))],
  ])('fail when a depth map %s, name its photo and leave no index, of an earlier run neither', async (why, plane) => {
    const maps = [
      { uuid: 'a', name: '1.jpg' },
      { uuid: 'b', name: '2.jpg' },
    ]
    const page = pageOf({
      depthMapList: () => JSON.stringify(maps),
      depthMapPlane: (uuid) => (uuid === 'b' ? plane() : 'AAAA'),
    })
    const prefix = join(tempDir('maps-'), 'out')
    const index = join(`${prefix}.depthmaps`, 'index.json')
    mkdirSync(`${prefix}.depthmaps`)
    writeFileSync(index, '{}')
    const written = writeExport(page, 'exportDepthMaps', prefix)
    await expect(written).rejects.toThrow(new RegExp(`2\\.jpg ${why}`))
    expect(existsSync(index)).toBe(false)
  })

  it.each([
    [true, 2, 1_250_001],
    ['all', 1, 2_500_001],
  ])('write a cloud in parts, with %s every %i. point, and say how many there were', async (wanted, stride, points) => {
    const totalPoints = 2_500_001
    const page = pageOf({
      cloudPointsProject: (o) => {
        const { values, ...part } = cloudPart({ ...o, totalPoints, width: 1 }, (i) => [i])
        return { ...part, b64: Buffer.from(values.buffer).toString('base64') }
      },
    })
    const file = join(tempDir('cloud-'), 'dense.bin')
    expect(await writeProjectCloud(page, 'dense', file, wanted)).toEqual({
      points,
      totalPoints,
      stride,
      width: 1,
      file,
    })
    const read = new Float64Array(Uint8Array.from(readFileSync(file)).buffer)
    expect(read).toHaveLength(points)
    expect(read.findIndex((v, k) => v !== k * stride)).toBe(-1)
  })
})

describe('applyPhotoVariant', () => {
  const files = ['a/1.jpg', 'a/2.jpg', 'a/3.jpg']
  const name = (f) => f.slice(2)

  it('takes what it includes and leaves out what it excludes, by file name', () => {
    expect(applyPhotoVariant(files, { exclude: ['2.jpg'] }, name)).toEqual(['a/1.jpg', 'a/3.jpg'])
    expect(applyPhotoVariant(files, { include: ['3.jpg', '1.jpg'], exclude: ['1.jpg'] }, name)).toEqual(['a/3.jpg'])
    expect(applyPhotoVariant(files, {}, name)).toEqual(files)
  })

  it('refuses a name that is not among the photos', () => {
    expect(() => applyPhotoVariant(files, { name: 'v1', exclude: ['4.jpg'] }, name)).toThrow(/v1: no photo 4.jpg/)
  })
})
