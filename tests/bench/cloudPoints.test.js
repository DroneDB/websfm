import { describe, it, expect, vi } from 'vitest'
import { memoryOctree } from '../../src/core/lod/octree.testutil.js'

// The cloud below is larger than one buffer, as one of 90 million points is in the browser.
vi.mock('../../src/core/bufferLimit.js', async (original) => ({
  ...(await original()),
  MAX_BUFFER_BYTES: 240_000,
  MAX_FLOAT64_XYZ_POINTS: 10_000,
}))
const { cloudDigest, cloudPoints } = await import('./cloudPoints.js')

describe('the points of a cloud', () => {
  const n = 40_000
  const pos = Float32Array.from({ length: 3 * n }, (_, i) => ((i * 7919) % 1000) / 8)
  const col = Uint8Array.from({ length: 3 * n }, (_, i) => i % 251)
  const nrm = Float32Array.from({ length: 3 * n }, (_, i) => (i % 3 === Math.floor(i / 3) % 3 ? 1 : 0))
  const attributes = { confidence: Uint8Array.from({ length: n }, (_, i) => i % 7) }
  const cloud = { count: n, pos, col, nrm, attributes }
  const noOctree = () => expect.fail('the octree was opened')

  it('are the arrays the cloud holds', async () => {
    expect(await cloudPoints(cloud, noOctree)).toEqual(cloud)
  })

  // Coordinates on the octree's steps and normals along an axis come back exactly.
  it('are read from its octree where it holds none, past one buffer too, with the same digest', async () => {
    const { lod, open } = await memoryOctree(cloud)
    const kept = { count: n, pos: null, lod }
    const read = await cloudPoints(kept, open)
    expect(read.pos).toBeInstanceOf(Float32Array)
    expect(read.pos).not.toEqual(pos)
    const digest = await cloudDigest(cloud, noOctree)
    expect(await cloudDigest(read, noOctree)).toBe(digest)
    expect(await cloudDigest(kept, open)).toBe(digest)
  })

  it('are none without a cloud, and an error where its octree does not open', async () => {
    expect(await cloudPoints(null)).toBeNull()
    const lost = { name: 'Dense', count: 1, pos: null, lod: {} }
    for (const read of [cloudPoints, cloudDigest])
      await expect(read(lost, async () => null)).rejects.toThrow('"Dense" cannot be read')
  })
})
