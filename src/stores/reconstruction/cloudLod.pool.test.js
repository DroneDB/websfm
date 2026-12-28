import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { fakeDir } from '../../utils/opfs/fakeOpfs.testutil.js'
import { cloudToLasParts } from '../../core/io/las.js'
import { makeLodOps } from '../../workers/ops/lod.js'

// The store over the workers' real operations, on a pool: only the messages between them
// are missing. Chunks of 2,000 points, so that a small cloud has many.
vi.mock('../../core/lod/build.js', async (original) => {
  const real = await original()
  return {
    ...real,
    distributeLod: (source, tmp, opts) => real.distributeLod(source, tmp, { ...opts, chunkMax: 2000 }),
    RANGE_MIN_POINTS: 5000,
    distributeShared: (ranges, ops) => real.distributeShared(ranges, ops, { chunkMax: 2000 }),
  }
})
const at = vi.hoisted(() => ({ ops: null, ranges: 0, chunks: 0, tiles: 0 }))
vi.mock('../../workers/computeClient.js', () => {
  const op =
    (name) =>
    async (input, { onLog, onProgress, signal } = {}) => {
      const emit = (ev, args) => (ev === 'log' ? onLog : onProgress)?.(...args)
      return (await at.ops[name]([input], { emit, signal })).result
    }
  const names = [
    'buildLod',
    'describeLodRange',
    'splitLodChunk',
    'finishLodPool',
    'transformLod',
    'extractLod',
    'readLodRun',
  ]
  return {
    POOL_SIZE: 3,
    ...Object.fromEntries(names.map((name) => [name, op(name)])),
    distributeLodRange: (...args) => (at.ranges++, op('distributeLodRange')(...args)),
    buildLodChunk: (...args) => (at.chunks++, op('buildLodChunk')(...args)),
    // Tiles of a size for this cloud, which the store does not go down to.
    planLodEdit: (input) => op('planLodEdit')({ ...input, tilePoints: 8000 }),
    editLodTile: (...args) => (at.tiles++, op('editLodTile')(...args)),
    releaseLodSource: async () => true,
    isAbort: (err) => err?.name === 'AbortError',
    runSignal: () => new AbortController().signal,
  }
})
const { createCloudLod } = await import('./cloudLod.js')

beforeEach(() => {
  const root = fakeDir()
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
  Object.assign(at, { ops: makeLodOps(), ranges: 0, chunks: 0, tiles: 0 })
})
afterEach(() => vi.unstubAllGlobals())

const storeOf = (clouds, errors) => {
  let ids = 0
  return createCloudLod({
    clouds,
    log: (text, level) => level === 'error' && errors.push(text),
    save: async () => {},
    projectId: () => 'p1',
    makeCloudId: () => `c${++ids}`,
    selectedCloudId: ref(null),
  })
}

describe('a cloud in memory, sorted into chunks over the pool', () => {
  it('is kept in an octree that holds every point once', async () => {
    const count = 20000
    const pos = new Float32Array(3 * count),
      col = new Uint8Array(3 * count)
    for (let i = 0; i < count; i++) {
      pos.set([i % 100, Math.floor(i / 100), Math.sin(i % 9)], 3 * i)
      col.set([i & 255, i >> 8, 0], 3 * i) // the point's index
    }
    const clouds = ref([{ id: 'c1', kind: 'dense', name: 'Dense cloud', count, pos, col, cameras: new Map() }])
    const errors = []
    const store = storeOf(clouds, errors)
    const meta = await store.buildCloudLod('c1')
    expect(errors).toEqual([])
    expect(at.ranges).toBe(3) // a range a worker
    expect(at.chunks).toBeGreaterThan(1)
    expect(meta.points).toBe(count)
    const [cloud] = clouds.value
    expect(cloud.pos).toBeNull()
    const seen = new Uint8Array(count)
    await store.withCloudPoints([cloud], (pointsOf) => {
      const read = pointsOf(cloud)
      for (let k = 0; k < count; k++) seen[read.col[3 * k] | (read.col[3 * k + 1] << 8)]++
    })
    expect(seen.every((v) => v === 1)).toBe(true)
  })
})

describe('a streamed cloud of several chunks, over the pool', () => {
  it('is imported, cropped and filtered with every point it should keep', async () => {
    const side = 150,
      count = side * side
    const pos = new Float64Array(3 * count)
    for (let i = 0; i < count; i++) pos.set([i % side, Math.floor(i / side), Math.sin(i % 9)], 3 * i)
    const file = new File([...cloudToLasParts({ count, pos })], 'site.las')
    const clouds = ref([])
    const errors = []
    const store = storeOf(clouds, errors)
    const pooled = async (step) => {
      at.chunks = 0
      const cloud = await step()
      expect(errors).toEqual([])
      expect(at.chunks).toBeGreaterThan(1)
      return cloud.count
    }
    expect(await pooled(() => store.importStreamedCloud(file))).toBe(count)
    const [source] = clouds.value
    // (what lies in the box goes)
    const box = { min: [-1, -1, -9], max: [side / 2 - 0.5, side, 9] }
    const crop = { mode: 'crop', settings: box, name: 'half' }
    expect(await pooled(() => store.editStreamedCloud(source, crop))).toBe(count / 2)
    // In tiles, each on a worker, whose outputs the octree is built from.
    const settings = { methods: ['sor'], sor: { k: 4, stdRatio: 1000 } }
    const filter = { mode: 'filter', settings, name: 'clean' }
    expect(await pooled(() => store.editStreamedCloud(source, filter))).toBe(count)
    expect(at.tiles).toBeGreaterThan(1)
  })
})
