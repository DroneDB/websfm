import { describe, it, expect } from 'vitest'
import { createProbe } from './probe.js'

const clock = () => {
  let t = 0
  return () => (t += 10)
}
const ok = (id, result) => ({ id, ok: true, result })

describe('createProbe', () => {
  it('asks the workers to measure only in a measurement run', () => {
    const off = { id: 1, op: 'matchGpu', args: [] }
    const on = { ...off }
    createProbe().onPost(0, off)
    createProbe({ measureGpu: true }).onPost(0, on)
    expect(off).not.toHaveProperty('gpuMeasure')
    expect(on.gpuMeasure).toBe(true)
  })

  it('times an octree build from its first job to the join over the pool', () => {
    const probe = createProbe({ now: clock() })
    probe.onPost(0, { id: 1, op: 'buildLod', args: [{ name: 'a', pool: { tmpDir: 'build-a' } }] })
    probe.onReply(0, ok(1, { pooled: {} }))
    probe.onPost(1, { id: 2, op: 'buildLodChunk', args: [{ tmpDir: 'build-a' }] })
    probe.onReply(1, { id: 2, ev: 'progress' })
    probe.onReply(1, ok(2, {}))
    expect(probe.take().octree).toEqual([])
    probe.onPost(0, { id: 3, op: 'finishLodPool', args: [{ tmpDir: 'build-a' }] })
    probe.onReply(0, ok(3, {}))
    expect(probe.take().octree).toEqual([{ name: 'a', startEpochMs: 10, endEpochMs: 60, ok: true }])
    probe.endBuilds()
    expect(probe.take().octree).toEqual([])
  })

  it('times a build whose points the pool sorts, from the first range to the join', () => {
    const probe = createProbe({ now: clock() })
    probe.onPost(0, { id: 1, op: 'describeLodRange', args: [{ tmpDir: 'build-a', name: 'a' }] })
    probe.onPost(1, { id: 2, op: 'describeLodRange', args: [{ tmpDir: 'build-a', name: 'a' }] })
    probe.onReply(0, ok(1, {}))
    probe.onReply(1, ok(2, {}))
    for (const [id, op] of ['distributeLodRange', 'splitLodChunk', 'buildLodChunk', 'finishLodPool'].entries()) {
      probe.onPost(0, { id: id + 3, op, args: [{ tmpDir: 'build-a' }] })
      probe.onReply(0, ok(id + 3, {}))
    }
    expect(probe.take().octree.map((b) => [b.name, b.ok])).toEqual([['a', true]])
  })

  it('ends a build the app gave up between two chunks, at its last message', () => {
    const probe = createProbe({ now: clock() })
    probe.onPost(0, { id: 1, op: 'buildLod', args: [{ name: 'a', pool: { tmpDir: 'build-a' } }] })
    probe.onReply(0, ok(1, { pooled: {} }))
    probe.onPost(1, { id: 2, op: 'buildLodChunk', args: [{ tmpDir: 'build-a' }] })
    probe.onReply(1, ok(2, {}))
    probe.endBuilds()
    expect(probe.take().octree).toEqual([{ name: 'a', startEpochMs: 10, endEpochMs: 40, ok: false }])
  })

  it('times a build on one worker, and one that failed', () => {
    const probe = createProbe({ now: clock() })
    probe.onPost(2, { id: 1, op: 'buildLod', args: [{ pool: null }] })
    probe.onReply(2, ok(1, { points: 5 }))
    probe.onPost(2, { id: 2, op: 'buildLod', args: [{}] })
    probe.onReply(2, { id: 2, ok: false, error: 'full' })
    expect(probe.take().octree.map((b) => b.ok)).toEqual([true, false])
  })

  it('collects backends, GPU times and engine spans, and hands them over once', async () => {
    const probe = createProbe({ now: clock() })
    await probe.engine(async () => {})
    probe.onPost(0, { id: 1, op: 'computeDepthMaps', args: [] })
    probe.onReply(0, ok(1, { summary: { backend: 'gpu', nMaps: 3 }, gpuTimes: { idleMs: 1 } }))
    probe.onPost(1, { id: 2, op: 'textureVisibility', args: [] })
    probe.onReply(1, ok(2, { gpu: { state: 'on' } }))
    probe.onPost(1, { id: 3, op: 'extractLod', args: [] })
    expect(probe.take()).toMatchObject({
      spans: [{ startEpochMs: 10, endEpochMs: 20 }],
      gpu: [{ worker: 0, idleMs: 1 }],
      depth: [{ backend: 'gpu', maps: 3 }],
      texture: ['on'],
      extracts: 1,
    })
    expect(probe.take()).toMatchObject({ spans: [], gpu: [], depth: [], texture: [], extracts: 0 })
  })
})
