import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFusionRun } from './fusionRun.js'
import { cancelRun, densify as workerDensify, endIdleWorkers } from '../../workers/computeClient.js'
import { ledger, registerHolder } from '../memory.js'
import { toasts } from '../../composables/useToasts.js'
import { render } from '../../core/i18n/index.js'

vi.mock('../../workers/computeClient.js', () => ({
  POOL_SIZE: 8,
  cancelRun: vi.fn(() => 1),
  releaseIdleWorkers: vi.fn(() => true),
  endIdleWorkers: vi.fn(() => 1),
  recycleWorker: vi.fn(() => true),
  densify: vi.fn(),
  fusePlanAnswer: vi.fn(),
  isAbort: (err) => err?.name === 'AbortError',
  meshify: vi.fn(),
  meshPrepare: vi.fn(),
  meshTile: vi.fn(),
  meshFinish: vi.fn(),
}))

const GiB = 1024 ** 3
beforeEach(() => vi.clearAllMocks())

describe('fusion over the pool', () => {
  const plan = {
    nMaps: 16,
    workers: 2,
    slabs: Array.from({ length: 6 }, (_, i) => ({ lo: i, hi: i + 1, cells: 100 })),
  }
  const runs = () =>
    createFusionRun({
      cancelled: () => false,
      log: vi.fn(),
      reconStatus: { value: 'idle' },
      withRegion: (s) => s,
    })

  it('stops every other slab once one fails, and reports that failure', async () => {
    const started = []
    let rejectFirst, resolveSecond
    workerDensify.mockImplementation((req) => {
      if (req.mode === 'plan') return Promise.resolve({ plan })
      started.push(req.slab)
      // The first slab fails while the second is still fusing.
      if (started.length === 1) return new Promise((_, rej) => (rejectFirst = rej))
      if (started.length === 2) return new Promise((res) => (resolveSecond = res))
      return Promise.resolve({ part: { count: 0 }, counters: {}, stream: {} })
    })
    const run = runs().densifyParallel([], {}, 16e9, 2, null, () => true)
    await vi.waitFor(() => expect(started.length).toBe(2))
    rejectFirst(new Error('Array buffer allocation failed'))
    await expect(run).rejects.toThrow('Array buffer allocation failed')
    expect(cancelRun).toHaveBeenCalledTimes(1)
    // The second worker finishes its slab and takes no other.
    resolveSecond({ part: { count: 0 }, counters: {}, stream: {} })
    await new Promise((r) => setTimeout(r, 10))
    expect(started).toHaveLength(2)
  })

  it('plans with the same cache per worker on any pool, as what fits decides the cell size', async () => {
    workerDensify.mockImplementation(async () => ({ refused: { needBytes: 1, availableBytes: 1 } }))
    for (const workers of [1, 3, 7, 8]) await runs().densifyParallel([], {}, 2 * GiB, workers, null, () => true)
    const settings = workerDensify.mock.calls.map(([r]) => r.settings)
    expect(settings.map((s) => s.parallel)).toEqual([1, 3, 7, 8])
    expect(new Set(settings.map((s) => s.cacheBytes))).toEqual(new Set([GiB / 16]))
    // Fewer workers ask for more, which the plan gives them where it fits.
    expect(settings.map((s) => s.cacheWantedBytes)).toEqual(
      [512 * 2 ** 20, GiB / 6, GiB / 14, GiB / 16].map(Math.floor),
    )
  })

  it('ends a worker once no slab is left for it, while the others still fuse', async () => {
    const finish = []
    workerDensify.mockImplementation((req) => {
      if (req.mode === 'plan') return Promise.resolve({ plan: { ...plan, slabs: plan.slabs.slice(0, 3) } })
      return new Promise((res) => finish.push(() => res({ part: { count: 0 }, counters: {}, stream: {} })))
    })
    const settle = () => new Promise((r) => setTimeout(r))
    const run = runs().densifyParallel([], {}, 16e9, 2, null, () => true)
    await vi.waitFor(() => expect(finish).toHaveLength(2))
    finish[0]()
    await vi.waitFor(() => expect(finish).toHaveLength(3))
    expect(endIdleWorkers).not.toHaveBeenCalled() // it took the third slab
    finish[1]()
    await settle()
    expect(endIdleWorkers.mock.calls).toEqual([[]]) // the idle ones only: the other still fuses
    finish[2]()
    // The join of these empty parts may fail; only the workers matter here.
    await run.catch(() => {})
    // All are done: also one that background work keeps busy goes, with that work.
    expect(endIdleWorkers.mock.calls).toEqual([[], [], [{ busyToo: true }]])
  })

  it('runs every slab when none fails', async () => {
    workerDensify.mockImplementation(async (req) => {
      if (req.mode === 'plan') return { plan }
      return { part: { count: 0 }, counters: {}, stream: {} }
    })
    // The join of these empty parts may fail; only the slabs started matter here.
    await runs()
      .densifyParallel([], {}, 16e9, 2, null, () => true)
      .catch(() => {})
    const slabs = workerDensify.mock.calls.filter(([r]) => r.mode === 'slab').map(([r]) => r.slab)
    expect(slabs.sort()).toEqual([0, 1, 2, 3, 4, 5])
    expect(cancelRun).not.toHaveBeenCalled()
  })
})

describe('fusion on one worker', () => {
  // One in-memory map: fusion runs on one worker, its buffers transferred there.
  const map = () => ({
    uuid: 'a',
    width: 2,
    height: 1,
    depth: new Float32Array(2),
    cost: new Float32Array(2),
    rgb: new Uint8Array(6),
  })
  const runs = (log, reconStatus, recovered, extra = {}) =>
    createFusionRun({
      // As dense.js words it: a cancel is logged at info and leaves the status idle.
      cancelled: (err, what, area) => {
        if (err?.name !== 'AbortError') return false
        log(`${what} cancelled`, 'info', area)
        reconStatus.value = 'idle'
        return true
      },
      depthMapInput: async () => ({ streamed: false, maps: [map()] }),
      depthMaps: { value: new Map() },
      images: { value: [] },
      loadDepthIndexIntoMeta: async () => recovered,
      log,
      mainSparseCloud: { value: {} },
      projects: { currentProjectId: 'p', currentSceneType: null },
      reconStatus,
      withRegion: (s) => s,
      ...extra,
    })

  // The octree is the step's last part, built once fusion's memory is released.
  it('ends with the octree of the new cloud, then saves it', async () => {
    workerDensify.mockResolvedValue({ cloud: { count: 1 }, summary: {} })
    const order = []
    const reconStatus = { value: 'idle' }
    const before = ledger.used()
    const run = runs(vi.fn(), reconStatus, true, {
      denseSummary: { value: null },
      upsertDenseCloud: () => ({ id: 'd', name: 'Dense', count: 1 }),
      keepInOctree: async (id) => order.push(['octree', id, reconStatus.value, ledger.used() - before]),
      save: async () => order.push(['save', reconStatus.value]),
    })
    await run.densify({ position: 'own' })
    expect(order).toEqual([
      ['octree', 'd', 'running', 0],
      ['save', 'done'],
    ])
  })

  it('logs a Cancel as a cancel, not a failure, and says when the maps went with it', async () => {
    workerDensify.mockRejectedValue(Object.assign(new Error('densify cancelled'), { name: 'AbortError' }))
    const log = vi.fn(),
      reconStatus = { value: 'idle' }
    await runs(log, reconStatus, false).densify({ position: 'own' })
    const levels = log.mock.calls.map(([, level]) => level)
    expect(levels).not.toContain('error')
    expect(log).toHaveBeenCalledWith('Dense cloud cancelled', 'info', 'Dense')
    expect(log.mock.calls.some(([m, l]) => l === 'warn' && /Depth Maps again/.test(m))).toBe(true)
    expect(reconStatus.value).toBe('idle')
  })

  it('keeps the cloud there was, and says so, when its memory plan refuses', async () => {
    // Past the buffers alone, with memory to spare: said too, with that limit's figures.
    const refused = { total: 2 * GiB, needBytes: 1.5 * GiB, availableBytes: GiB }
    workerDensify.mockResolvedValue({ refused, mapBuffers: [] })
    const reconStatus = { value: 'idle' }
    // Nothing that would take the new cloud is given: a refusal must not reach for it.
    const settings = { position: 'own', memBudgetBytes: GiB, ramBudgetBytes: 16 * GiB }
    expect(await runs(vi.fn(), reconStatus, true).densify(settings)).toEqual({ refused: true })
    expect(reconStatus.value).toBe('error')
    expect(render(toasts.value.at(-1).detail)).toContain('about 1.5 GB of memory and 1.0 GB is available')
  })

  // A budget that is one step's working memory: beside a 95 M-point cloud a plan with all
  // of it ran the tab past its limit.
  it('plans with what the open project leaves of an older budget', async () => {
    registerHolder('test', () => ({ bytes: 3 * GiB, pool: GiB }))
    workerDensify.mockRejectedValue(new Error('enough'))
    const budgets = async (settings) => {
      await runs(vi.fn(), { value: 'idle' }, true).densify({ position: 'own', ...settings })
      const { memBudgetBytes, ramBudgetBytes } = workerDensify.mock.lastCall[0].settings
      return [ramBudgetBytes / GiB, memBudgetBytes / GiB]
    }
    const older = { memBudgetBytes: 12 * GiB, ramBudgetBytes: 16 * GiB }
    expect(await budgets(older)).toEqual([13, 11])
    // A total for the tab has the project out of it already.
    expect(await budgets({ ...older, ramBudgetBytes: 24 * GiB, memCapacityBytes: 24 * GiB })).toEqual([16, 12])
    registerHolder('test', () => ({ bytes: 0 }))
  })

  it('still reports a real failure as one', async () => {
    workerDensify.mockRejectedValue(new Error('out of memory'))
    const log = vi.fn(),
      reconStatus = { value: 'idle' }
    await runs(log, reconStatus, true).densify({ position: 'own' })
    expect(log.mock.calls.some(([m, l]) => l === 'error' && /Dense cloud failed: out of memory/.test(m))).toBe(true)
    expect(reconStatus.value).toBe('error')
  })
})

// A run that fused in slabs makes its cloud from the slabs: the octree first, no join.
describe('the cloud of a run that fused in slabs', () => {
  const plan = { nMaps: 16, workers: 2, gates: {}, mergeCell: 1, estCells: 2, slabs: [{ cells: 1 }, { cells: 1 }] }
  const part = (at) => ({
    count: 1,
    pos: Float32Array.of(at, 0, 0),
    col: new Uint8Array(3),
    nrm: Float32Array.of(0, 0, 1),
  })
  const octree = { points: 2, dataFile: 'a.lod' }

  it.each([
    ['is stored from the slabs, where an octree can be had', async () => octree, { count: 2, lod: octree }],
    ['is joined from them where none can', async () => null, { count: 2, pos: Float32Array.of(0, 0, 0, 1, 0, 0) }],
    [
      'is joined from them and kept when its octree is cancelled',
      async () => {
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      },
      { count: 2, pos: Float32Array.of(0, 0, 0, 1, 0, 0) },
    ],
  ])('%s', async (_, buildOctreeOfParts, made) => {
    workerDensify.mockImplementation(async (req) => {
      if (req.mode === 'plan') return { plan }
      return { part: part(req.slab), counters: {}, stream: {} }
    })
    const upsertDenseCloud = vi.fn((cloud) => ({ id: 'd', name: 'Dense', ...cloud }))
    const denseSummary = { value: null }
    const save = vi.fn()
    const maps = Array.from({ length: 16 }, (_, i) => ({ uuid: `${i}`, width: 1, height: 1 }))
    const run = createFusionRun({
      cancelled: (err) => err?.name === 'AbortError',
      denseSummary,
      depthMapInput: async () => ({ streamed: true, maps }),
      depthMaps: { value: new Map() },
      images: { value: [] },
      log: vi.fn(),
      mainSparseCloud: { value: {} },
      projects: { currentProjectId: 'p', currentSceneType: null },
      reconStatus: { value: 'idle' },
      withRegion: (s) => s,
      upsertDenseCloud,
      buildOctreeOfParts,
      save,
    })
    await run.densify({ position: 'own' })
    expect(upsertDenseCloud).toHaveBeenCalledOnce()
    expect(upsertDenseCloud.mock.calls[0][0]).toEqual(expect.objectContaining(made))
    expect(denseSummary.value).not.toBeNull()
    expect(save).toHaveBeenCalledOnce()
  })
})
