import { describe, it, expect } from 'vitest'
import { cloudPoints } from './cloudPoints.js'
import { pointSetDigest } from './digest.js'
import { memoryOctree } from '../../src/core/lod/octree.testutil.js'

describe('cloudPoints', () => {
  const n = 40_000
  const pos = Float32Array.from({ length: 3 * n }, (_, i) => ((i * 7919) % 1000) / 8)
  const col = Uint8Array.from({ length: 3 * n }, (_, i) => i % 251)

  it('gives the arrays a cloud holds', async () => {
    const cloud = { count: n, pos, col }
    const read = await cloudPoints(cloud, () => expect.fail('the octree was opened'))
    expect(read).toEqual({ count: n, pos, col, nrm: null, attributes: null })
  })

  // Coordinates on the octree's steps come back exactly, in another order.
  it('reads the same points from the octree of a cloud that holds none', async () => {
    const { lod, open } = await memoryOctree({ count: n, pos, col })
    const read = await cloudPoints({ count: n, pos: null, lod }, open)
    expect(read.pos).toBeInstanceOf(Float32Array)
    expect(read.pos).not.toEqual(pos)
    expect(await pointSetDigest(read)).toBe(await pointSetDigest({ count: n, pos, col }))
  })

  it('is null without a cloud or its octree', async () => {
    expect(await cloudPoints(null)).toBeNull()
    expect(await cloudPoints({ count: 1, pos: null, lod: {} }, async () => null)).toBeNull()
  })
})
