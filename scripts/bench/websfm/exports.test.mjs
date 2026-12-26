import { describe, expect, it } from 'vitest'
import { depthFileName, meshPly } from './exports.mjs'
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
