import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { makeLodOps } from './lod.js'
import { fakeDir } from '../../utils/opfs/fakeOpfs.testutil.js'
import { CHUNK_MAX } from '../../core/lod/build.js'
import { joinCloudParts } from '../../core/dense/cloudParts.js'

let root, dir, made
beforeEach(() => {
  made = () => {}
  const told = (name) => made(name)
  root = fakeDir(told)
  dir = fakeDir(told)
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
})
afterEach(() => vi.unstubAllGlobals())
const tmp = async () => (await root.getDirectoryHandle('websfm')).getDirectoryHandle('tmp')

// Enough points for two chunks, so that a pool would share them.
const count = CHUNK_MAX + 1000
const cloud = () => {
  const pos = new Float32Array(3 * count)
  for (let i = 0; i < count; i++) pos.set([(i % 1500) * 0.7, Math.floor(i / 1500) * 0.9, i % 7], 3 * i)
  return { count, pos, col: null, attributes: {} }
}

describe('an octree build in parts', () => {
  const ops = makeLodOps()
  // Runs `job`, given up as soon as it makes a file whose name `at` knows.
  const giveUpAt = async (at, job) => {
    const stop = new AbortController()
    made = (name) => at.test(name) && stop.abort()
    const how = await job({ emit: () => {}, signal: stop.signal }).then(
      () => 'finished',
      (err) => (err === stop.signal.reason || err.cause === stop.signal.reason ? 'stopped' : err),
    )
    made = () => {}
    return how
  }

  it('stops while it sorts the points, in the join and in a chunk, with no file open, and what it wrote can go', async () => {
    const folders = () => root.entries.get('websfm')?.entries.get('tmp')?.entries
    const build = (context) => ops.buildLod([{ cloud: cloud(), dir, name: 'a', pool: { tmpDir: 'build-a' } }], context)
    expect(await giveUpAt(/^c/, build)).toBe('stopped')
    expect([...folders().keys()]).toEqual([])

    const { pooled: state } = (await build({ emit: () => {} })).result
    expect(state.chunks.length).toBeGreaterThan(1)
    const parts = []
    for (const [index, chunk] of state.chunks.entries())
      if (index)
        parts.push({ index, ...(await ops.buildLodChunk([{ tmpDir: 'build-a', state, chunk, index }])).result })
    const chunk = (context) =>
      ops.buildLodChunk([{ tmpDir: 'build-a', state, chunk: state.chunks[0], index: 0 }], context)
    expect(await giveUpAt(/^part-0/, chunk)).toBe('stopped')
    await (await tmp()).removeEntry('build-a')

    await (await tmp()).getDirectoryHandle('build-a', { create: true })
    const join = (context) => ops.finishLodPool([{ tmpDir: 'build-a', state, parts, dir, name: 'a' }], context)
    expect(await giveUpAt(/^a\.lod/, join)).toBe('stopped')
    expect([...folders().keys(), ...dir.entries.keys()]).toEqual([])

    // An import or an edit cannot be given up: the same three parts without a signal.
    const again = (await build({ emit: () => {} })).result.pooled
    const all = []
    for (const [index, chunk] of again.chunks.entries())
      all.push({ index, ...(await ops.buildLodChunk([{ tmpDir: 'build-a', state: again, chunk, index }])).result })
    const joined = await ops.finishLodPool([{ tmpDir: 'build-a', state: again, parts: all, dir, name: 'a' }], {
      emit: () => {},
    })
    expect(joined.result.points).toBe(count)
    expect([...folders().keys(), ...dir.entries.keys()]).toEqual(['a.lod', 'a.hier'])
  })
})

describe('an octree built from the slabs of a fusion', () => {
  // Two slabs that end inside one section, whose points they give merged by their pixels.
  const slab = (pixels, first) => {
    const count = pixels.length
    return {
      count,
      pos: Float32Array.from({ length: 3 * count }, (_, i) => pixels[Math.floor(i / 3)] + (i % 3) * first),
      col: Uint8Array.from({ length: 3 * count }, (_, i) => pixels[Math.floor(i / 3)] % 256),
      nrm: Float32Array.from({ length: 3 * count }, (_, i) => (i % 3 === 2 ? 1 : 0)),
      sections: { first: 0, counts: [count], maps: [0], px: Uint32Array.from(pixels), ends: Uint32Array.of(count) },
    }
  }
  const slabs = () => {
    const pixels = Array.from({ length: 3000 }, (_, i) => i)
    return [
      slab(
        pixels.filter((i) => i % 3),
        1,
      ),
      slab(
        pixels.filter((i) => !(i % 3)),
        1,
      ),
    ]
  }

  it('is the octree of the joined cloud, byte for byte', async () => {
    const ops = makeLodOps()
    const files = async (input) => {
      dir = fakeDir(() => {})
      await ops.buildLod([{ ...input, dir, name: 'a' }], { emit: () => {} })
      const bytes = async (name) =>
        new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer())
      return [await bytes('a.lod'), await bytes('a.hier')]
    }
    const joined = joinCloudParts(slabs())
    // The slabs' points alternate in the cloud: joined in the order of their pixels.
    expect([joined.pos[0], joined.pos[3], joined.pos[6], joined.pos[9]]).toEqual([0, 1, 2, 3])
    expect(await files({ parts: slabs() })).toEqual(await files({ cloud: joined }))
  })
})
