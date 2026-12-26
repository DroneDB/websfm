import { describe, it, expect } from 'vitest'
import {
  bytesDigest,
  canonicalJson,
  keyedDigest,
  keypointsDigest,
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

  it('takes a sparse model by camera name, its tracks as sets', async () => {
    const model = (viewNames, vcam, vkp) => ({
      cameras: viewNames.map((name) => ({ name, t: [name.length] })),
      viewNames,
      points: { pos: new Float64Array([1, 2, 3]), vcount: new Uint32Array([2]), vcam, vkp },
    })
    const digest = await sparseDigest(model(['a', 'b'], [0, 1], [5, 6]))
    expect(await sparseDigest(model(['b', 'a'], [0, 1], [6, 5]))).toBe(digest)
    expect(await sparseDigest(model(['a', 'b'], [0, 1], [6, 5]))).not.toBe(digest)
  })

  it("covers a keypoint's position, scale and descriptor", async () => {
    const kp = (x, scale, d) => ({
      data: new Float32Array([x, 2, 0.1, 0.2, scale, 9]),
      stride: 6,
      descriptors: new Uint8Array([d]),
    })
    const digest = await keypointsDigest(kp(1, 3, 4))
    for (const other of [kp(2, 3, 4), kp(1, 5, 4), kp(1, 3, 5)]) expect(await keypointsDigest(other)).not.toBe(digest)
  })
})
