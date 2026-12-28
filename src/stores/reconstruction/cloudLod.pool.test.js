import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { fakeDir } from '../../utils/opfs/fakeOpfs.testutil.js'
import { cloudToLasParts } from '../../core/io/las.js'
import { makeLodOps } from '../../workers/ops/lod.js'
import { openStep, setMemoryRuntime } from '../memory.js'
import * as opfs from '../../utils/opfs.js'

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
// `pool`: its size. `held`: whether the jobs of a build wait for each other and end in the
// reverse of the order they started in; `ended`: the kinds of job, as they ended; `building`:
// the chunks being built, `most` the most at once.
const at = vi.hoisted(() => ({ ops: null, pool: 3, held: null, ended: [], chunks: 0, building: 0, most: 0, tiles: 0 }))
vi.mock('../../workers/computeClient.js', () => {
  const op =
    (name) =>
    async (input, { onLog, onProgress, signal } = {}) => {
      const emit = (ev, args) => (ev === 'log' ? onLog : onProgress)?.(...args)
      return (await at.ops[name]([input], { emit, signal })).result
    }
  // One at a time, the last started first: the answers come in another order than the jobs.
  let releasing = false
  async function release() {
    releasing = true
    while (at.held.length) await at.held.pop()()
    releasing = false
  }
  const heldOp =
    (name) =>
    (...args) => {
      if (!at.held) return op(name)(...args)
      const job = args[0].suffix ?? args[0].index ?? args[0].chunk.key.join('-')
      return new Promise((resolve, reject) => {
        at.held.push(() =>
          op(name)(...args)
            .then(resolve, reject)
            .finally(() => at.ended.push([name, job])),
        )
        if (!releasing) queueMicrotask(() => releasing || release())
      })
    }
  const names = ['buildLod', 'describeLodRange', 'finishLodPool', 'transformLod', 'extractLod', 'readLodRun']
  return {
    get POOL_SIZE() {
      return at.pool
    },
    ...Object.fromEntries(names.map((name) => [name, op(name)])),
    distributeLodRange: heldOp('distributeLodRange'),
    splitLodChunk: heldOp('splitLodChunk'),
    buildLodChunk: (...args) => {
      at.chunks++
      at.most = Math.max(at.most, ++at.building)
      return heldOp('buildLodChunk')(...args).finally(() => at.building--)
    },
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
  Object.assign(at, { ops: makeLodOps(), pool: 3, held: null, ended: [], chunks: 0, building: 0, most: 0, tiles: 0 })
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
  const count = 20000
  // Every fifth point in a corner of a few metres: its chunk has to be split.
  const cloudOf = (id, { colour, normals }) => {
    const pos = new Float32Array(3 * count),
      col = new Uint8Array(3 * count),
      nrm = new Float32Array(3 * count)
    for (let i = 0; i < count; i++) {
      const near = i % 5 === 0
      pos.set(near ? [(i % 97) / 40, (i % 89) / 40, (i % 83) / 40] : [i % 100, Math.floor(i / 100), 0], 3 * i)
      col.set([i & 255, i >> 8, 0], 3 * i)
      nrm.set([Math.sin(i), Math.cos(i), 0], 3 * i)
    }
    const arrays = { pos, col: colour ? col : null, ...(normals ? { nrm } : {}) }
    return { id, kind: 'dense', name: 'Dense cloud', count, ...arrays, cameras: new Map() }
  }
  // The files of the octree a store builds of it.
  async function filesOf(cloud) {
    const clouds = ref([cloud])
    const errors = []
    const meta = await storeOf(clouds, errors).buildCloudLod(cloud.id)
    expect(errors).toEqual([])
    expect(meta.points).toBe(count)
    expect(clouds.value[0].pos).toBeNull()
    const bytes = async (name) => new Uint8Array(await (await opfs.loadLodFile('p1', name)).arrayBuffer())
    return [await bytes(meta.dataFile), await bytes(meta.hierarchyFile)]
  }

  it.each([
    ['with colour', { colour: true, normals: false }],
    ['with normals and without colour', { colour: false, normals: true }],
  ])('%s, is the octree a pool of one builds, byte for byte, in whatever order its jobs end', async (_, has) => {
    at.pool = 1
    const one = await filesOf(cloudOf('c1', has))
    expect(at.chunks).toBe(0)
    Object.assign(at, { pool: 3, held: [] })
    const pooled = await filesOf(cloudOf('c2', has))
    const ended = (kind) => at.ended.filter(([name]) => name === kind).map(([, job]) => job)
    expect(ended('distributeLodRange')).toEqual(['.r2', '.r1', '.r0'])
    expect(ended('splitLodChunk').length).toBeGreaterThan(0)
    expect(ended('buildLodChunk').slice(0, 2)).toEqual([2, 1]) // then the ones that took their places
    expect(pooled).toEqual(one)
  })

  it.each([
    ['nothing else holds it: one on each worker', false, 3],
    ['a step holds it: one at a time', true, 1],
  ])('builds as many chunks at once as the free part of the budget takes, where %s', async (_, busy, most) => {
    const budget = { memBudgetBytes: 2 ** 30, ramBudgetBytes: 2 ** 30 }
    setMemoryRuntime(() => budget)
    const step = busy ? openStep('ortho', budget) : null
    try {
      await filesOf(cloudOf('c1', { colour: true, normals: false }))
      expect(at.most).toBe(most)
    } finally {
      step?.release()
      setMemoryRuntime(() => ({}))
    }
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
