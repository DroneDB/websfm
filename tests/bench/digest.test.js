import { describe, it, expect } from 'vitest'
import {
  addedTo,
  bytesDigest,
  canonicalJson,
  createPointSet,
  keyedDigest,
  keypointsDigest,
  meshContentDigest,
  modelsDigest,
  pairDigest,
  pointSetDigest,
  sparseDigest,
} from './digest.js'

describe('bytesDigest', () => {
  it('sees every byte, across the pieces it hashes, and takes shared memory', async () => {
    const big = new Uint8Array(5 * 2 ** 20)
    const same = await bytesDigest(big)
    expect(same).toMatch(/^sha256:[0-9a-f]{64}$/)
    const shared = new Uint8Array(new SharedArrayBuffer(big.length))
    expect(await bytesDigest(shared)).toBe(same)
    big[big.length - 1] = 1
    expect(await bytesDigest(big)).not.toBe(same)
  })
})

describe('order and ids', () => {
  it('writes equal values alike, ids as names', () => {
    const names = new Map([['u1', 'a.jpg']])
    expect(canonicalJson({ b: 1, a: ['u1'] }, names)).toBe('{"a":["a.jpg"],"b":1}')
    expect(canonicalJson({ u1: 2 }, names)).toBe('{"a.jpg":2}')
  })

  it('does not depend on the order of named items', async () => {
    const a = [
      ['1.jpg', 'x'],
      ['2.jpg', 'y'],
    ]
    expect(await keyedDigest(a)).toBe(await keyedDigest([a[1], a[0]]))
    expect(await keyedDigest(a)).not.toBe(await keyedDigest([a[0], ['2.jpg', 'z']]))
  })

  it('reads a pair the same stored either way round', async () => {
    const F = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ]
    const Ft = F[0].map((_, c) => F.map((row) => row[c]))
    const one = await pairDigest({ nameA: 'a', nameB: 'b', matches: [0, 7, 1, 3], F })
    const other = await pairDigest({ nameA: 'b', nameB: 'a', matches: [3, 1, 7, 0], F: Ft })
    expect(other).toEqual(one)
    expect(await pairDigest({ nameA: 'a', nameB: 'b', matches: [0, 7, 1, 4], F })).not.toEqual(one)
  })

  it.each([{ rawCount: 9 }, { inlierCount: 1 }, { enabled: false }, { weak: true }, { hfRatio: 0.5 }])(
    'sees every stored field of a pair: %o',
    async (change) => {
      const pair = { nameA: 'a', nameB: 'b', matches: [0, 7], F: null, rawCount: 8, inlierCount: 2, hfRatio: null }
      expect(await pairDigest({ ...pair, ...change })).not.toEqual(await pairDigest(pair))
    },
  )

  it('sums a cloud as a set of points', async () => {
    const cloud = (order, col = [1, 2, 3, 4, 5, 6, 1, 2, 3]) => {
      const p = [
        [0, 0, 1],
        [2, 0, 0],
        [0, 3, 0],
      ]
      return {
        count: order.length,
        pos: new Float32Array(order.flatMap((i) => p[i])),
        col: new Uint8Array(order.flatMap((i) => col.slice(3 * i, 3 * i + 3))),
      }
    }
    const digest = await pointSetDigest(cloud([0, 1, 2]))
    expect(await pointSetDigest(cloud([2, 0, 1]))).toBe(digest)
    expect(await pointSetDigest(cloud([0, 1, 1]))).not.toBe(digest)
    expect(await pointSetDigest(cloud([0, 1, 2], [9, 2, 3, 4, 5, 6, 1, 2, 3]))).not.toBe(digest)
  })

  it('takes a cloud in pieces, its attributes included', async () => {
    const piece = (x, intensity) => ({
      count: x.length,
      pos: new Float64Array(x.flatMap((v) => [v, 0, 0])),
      attributes: { intensity: new Uint16Array(intensity) },
    })
    const inPieces = (...pieces) => {
      const set = createPointSet()
      pieces.forEach(set.add)
      return set.digest()
    }
    const whole = await pointSetDigest(piece([1, 2, 3], [7, 8, 9]))
    expect(await inPieces(piece([3], [9]), piece([1, 2], [7, 8]))).toBe(whole)
    expect(await inPieces(piece([3], [9]), piece([1, 2], [8, 7]))).not.toBe(whole)
    expect(() => inPieces(piece([3], [9]), { count: 1, pos: new Float64Array(3) })).toThrow(/cannot take/)
  })

  it('takes a sparse model by camera name, its tracks as sets', async () => {
    const model = (viewNames, vcam, vkp, more) => ({
      cameras: viewNames.map((name) => ({ name, t: [name.length] })),
      viewNames,
      points: {
        pos: new Float64Array([1, 2, 3]),
        vcount: new Uint32Array([2]),
        vcam,
        vkp,
        vx: new Float32Array(vkp.map((v) => v * 10)),
        vy: new Float32Array(2),
        ...more,
      },
    })
    const digest = await sparseDigest(model(['a', 'b'], [0, 1], [5, 6]))
    expect(await sparseDigest(model(['b', 'a'], [0, 1], [6, 5]))).toBe(digest)
    expect(await sparseDigest(model(['a', 'b'], [0, 1], [6, 5]))).not.toBe(digest)
    // The pixel of one observation.
    const moved = { vy: new Float32Array([0, 0.5]) }
    expect(await sparseDigest(model(['a', 'b'], [0, 1], [5, 6], moved))).not.toBe(digest)
  })

  it('takes the check of a model by the names of its pairs', async () => {
    const digest = (uuids, a, b, held, matches) => {
      const empty = new Uint32Array(0)
      const points = { pos: new Float64Array(0), vcount: empty, vcam: empty, vkp: empty }
      const pairCheck = { version: 1, epiTolPx: 2, uuids, a, b, held, matches }
      const names = new Map(uuids.map((u) => [u, u.slice(1)]))
      return sparseDigest({ cameras: [], viewNames: [], points, pairCheck }, names)
    }
    const one = await digest(['1a', '1b', '1c'], [0, 1], [1, 2], [-1, 2], [5, 6])
    expect(await digest(['2c', '2b', '2a'], [0, 2], [1, 1], [0, -1], [6, 5])).toBe(one)
    expect(await digest(['1a', '1b', '1c'], [0, 1], [1, 2], [-1, 1], [5, 6])).not.toBe(one)
  })

  it('counts the models a run could not join, in any order', async () => {
    const digest = await modelsDigest('m', ['x', 'y'])
    expect(await modelsDigest('m', ['y', 'x'])).toBe(digest)
    expect(await modelsDigest('m', ['x'])).not.toBe(digest)
  })

  it("covers a keypoint's every column, its colour and its descriptor", async () => {
    const row = [1, 2, 0.1, 0.2, 3, 9]
    const kp = (data = row, rgb = 7, d = 4) => ({
      data: new Float32Array(data),
      rgb: new Uint8Array([rgb]),
      descriptors: new Uint8Array([d]),
    })
    const digest = await keypointsDigest(kp())
    for (let k = 0; k < row.length; k++)
      expect(await keypointsDigest(kp(row.map((v, i) => (i === k ? v + 1 : v))))).not.toBe(digest)
    expect(await keypointsDigest(kp(row, 8))).not.toBe(digest)
    expect(await keypointsDigest(kp(row, 7, 5))).not.toBe(digest)
  })
})

describe('meshes', () => {
  it('sees the vertex colours, of a textured mesh too', async () => {
    const mesh = (red) => ({
      pos: new Float32Array([0, 1, 2]),
      idx: new Uint32Array([0, 0, 0]),
      col: new Uint8Array([red, 0, 0]),
      uv: new Float32Array(2),
      groups: [],
    })
    expect(await meshContentDigest(mesh(1))).not.toBe(await meshContentDigest(mesh(2)))
    expect(await meshContentDigest(mesh(1), ['page'])).not.toBe(await meshContentDigest(mesh(2), ['page']))
    expect(await meshContentDigest(mesh(1), ['page'])).not.toBe(await meshContentDigest(mesh(1)))
  })

  it('finds the mesh a stage added, also where it replaced one, and none when it added none', () => {
    const old = { id: 'm1', kind: 'mesh' }
    const cloud = { id: 'd1', kind: 'dense' }
    const wanted = (c) => c.kind === 'mesh'
    const added = { id: 'm2', kind: 'mesh' }
    expect(addedTo([old], [added, old, cloud], wanted)).toBe(added)
    const replaced = { id: 'm1', kind: 'mesh' }
    expect(addedTo([old], [replaced], wanted)).toBe(replaced)
    expect(addedTo([old], [old, cloud], wanted)).toBeNull()
  })
})
