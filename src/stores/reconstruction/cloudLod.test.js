import { describe, it, expect, vi } from 'vitest'
import { nextTick, ref, watch } from 'vue'

const worker = vi.hoisted(() => ({
  buildLod: null,
  extractLod: null,
  saved: null, // what the store's save saw
  readLodRun: null,
  editCloud: null,
  densify: null,
  run: null,
  filesMissing: true,
  files: null, // by name, where a test reads an octree
  project: 'p1',
  pool: 1,
}))
vi.mock('../../utils/opfs.js', () => ({
  loadLodFile: vi.fn(async (_, name) => {
    if (worker.files) return worker.files[name]
    if (!worker.filesMissing) return {}
    const e = new Error('not found')
    e.name = 'NotFoundError'
    throw e
  }),
  lodDir: async () => ({ removeEntry: async () => {} }),
  lodBuildLock: (name) => name,
  pruneLodFiles: vi.fn(async () => 0),
  removeLodBuildFiles: vi.fn(async () => true),
}))
vi.mock('../../workers/computeClient.js', () => ({
  get POOL_SIZE() {
    return worker.pool
  },
  buildLodChunk: (...args) => worker.buildLodChunk(...args),
  finishLodPool: (...args) => worker.finishLodPool(...args),
  planLodEdit: (...args) => worker.planLodEdit(...args),
  editLodTile: (...args) => worker.editLodTile(...args),
  transformLod: (...args) => worker.transformLod(...args),
  releaseLodSource: vi.fn(async () => true),
  buildLod: (...args) => worker.buildLod(...args),
  editCloud: (...args) => worker.editCloud(...args),
  densify: (...args) => worker.densify(...args),
  releaseIdleWorkers: () => true,
  endIdleWorkers: () => 0,
  cancelRun: () => 0,
  extractLod: (...args) => worker.extractLod(...args),
  readLodRun: (...args) => worker.readLodRun(...args),
  isAbort: (err) => err?.name === 'AbortError',
  runSignal: () => worker.run.signal,
}))
const abort = () => Object.assign(new Error('cancelled'), { name: 'AbortError' })

const { createCloudLod, holdLodBuilds, holdCloudArrays, lodWait } = await import('./cloudLod.js')
const memory = await import('../memory.js')
const { toasts } = await import('../../composables/useToasts.js')
const { planTiledEdit } = await import('../../core/lod/transform.js')
const { LOD_MIN_POINTS } = await import('../../core/lod/build.js')
const { removeLodBuildFiles, pruneLodFiles } = await import('../../utils/opfs.js')
const { makeLodOps } = await import('../../workers/ops/lod.js')
const { createCloudEdits } = await import('./cloudEdits.js')
const { serializeCloud, deserializeCloud } = await import('./cloudSerde.js')
const { createFusionRun } = await import('./fusionRun.js')
const { planExtract, extractPoints } = await import('../../core/lod/extract.js')
const { memoryOctree } = await import('../../core/lod/octree.testutil.js')
const { READ_PIECE_BYTES } = await import('../../core/lod/reader.js')
const { bigArrayCaps, setBigArrayCaps, isSharedArray } = await import('../../core/bigArray.js')
const { useWorkflowRunner } = await import('../../composables/useWorkflowRunner.js')
const { createWorkflow } = await import('../../core/workflow.js')

const lod = { dataFile: 'c-a.lod', hierarchyFile: 'c-a.hier', points: 2 }
function setup(cloud) {
  const clouds = ref([cloud])
  const log = vi.fn()
  const store = createCloudLod({
    clouds,
    log,
    save: vi.fn(() => worker.saved?.(clouds.value)),
    projectId: () => worker.project,
    makeCloudId: () => 'x',
    selectedCloudId: ref(null),
  })
  return { clouds, log, store }
}

describe('the arrays of a cloud kept in its octree', () => {
  const n = 30_000
  const pos = Float32Array.from({ length: 3 * n }, (_, i) => ((i * 7919) % 1000) / 8)
  const col = Uint8Array.from({ length: 3 * n }, (_, i) => i % 251)
  const classification = Uint8Array.from({ length: n }, (_, i) => i % 7)
  const nrm = Float32Array.from({ length: 3 * n }, (_, i) => (i % 3 === 2 ? 1 : 0))

  // `spare`: what the budget leaves beside the arrays, shared by the three workers.
  it.each([
    ['into shared memory', true],
    ['on a page without shared memory', false],
    ['in smaller pieces under a tight budget', true, 300_000],
  ])('are every point in the order of the nodes, read on the pool %s', async (_, shared, spare) => {
    const octree = await memoryOctree({ count: n, pos, col, nrm, attributes: { classification } }, { leafMax: 2000 })
    const lod = { ...octree.lod, dataFile: 'a.lod', hierarchyFile: 'a.hier' }
    worker.files = { 'a.lod': octree.files.data, 'a.hier': octree.files.hierarchy }
    worker.pool = 3
    const workers = [],
      slices = [],
      during = []
    worker.readLodRun = async (input, { worker: w }) => {
      workers.push(w)
      during.push(memory.pageHeld().bytes)
      const { size } = input.data
      const data = { size, slice: (a, b) => (slices.push(b - a), input.data.slice(a, b)) }
      return (await makeLodOps().readLodRun([{ ...input, data }], {})).result
    }
    setBigArrayCaps(shared ? null : { ...bigArrayCaps(), shared: false })
    if (spare) {
      const budget = 28 * n + spare
      memory.setMemoryRuntime(() => ({ memBudgetBytes: budget, ramBudgetBytes: budget }))
    }
    const piece = spare ? spare / 3 : READ_PIECE_BYTES
    try {
      const { clouds, store } = setup({ id: 'c', kind: 'dense', count: n, pos: null, lod, keptInOctree: true })
      const [got, held] = await store.withCloudPoints([clouds.value[0]], (pointsOf) => [
        pointsOf(clouds.value[0]),
        memory.pageHeld().bytes,
      ])
      const source = await octree.open()
      const whole = await extractPoints(source, planExtract(source.nodes, lod), lod)
      expect(isSharedArray(got.pos)).toBe(shared)
      expect(got.pos).toEqual(Float32Array.from(whole.pos))
      expect(got.col).toEqual(whole.col)
      expect(got.nrm).toEqual(whole.nrm)
      expect(got.attributes).toEqual(whole.attributes)
      expect(workers).toEqual([0, 1, 2])
      // Held on the page while it is read from, and not afterwards: the arrays, and, while the
      // workers read, their pieces of the data file, never more than the file.
      expect(held - memory.pageHeld().bytes).toBe(28 * n)
      expect(during[0] - memory.pageHeld().bytes).toBe(28 * n + Math.min(3 * piece, lod.dataBytes))
      expect(Math.max(...slices)).toBeLessThanOrEqual(piece)
    } finally {
      memory.setMemoryRuntime(() => ({}))
      setBigArrayCaps()
      Object.assign(worker, { files: null, pool: 1 })
    }
  })

  it('give a run what it takes of each point alone, positions in doubles where it asks, and hold that', async () => {
    const octree = await memoryOctree({ count: n, pos, col, nrm, attributes: { classification } }, { leafMax: 2000 })
    const lod = { ...octree.lod, dataFile: 'a.lod', hierarchyFile: 'a.hier' }
    worker.files = { 'a.lod': octree.files.data, 'a.hier': octree.files.hierarchy }
    worker.readLodRun = async (input) => (await makeLodOps().readLodRun([input], {})).result
    try {
      const { clouds, store } = setup({ id: 'c', kind: 'dense', count: n, pos: null, lod, keptInOctree: true })
      const [got, held] = await store.withCloudPoints(
        [clouds.value[0]],
        (pointsOf) => [pointsOf(clouds.value[0]), memory.pageHeld().bytes],
        { colour: false, normals: false, attributes: ['classification'], wide: true },
      )
      const source = await octree.open()
      const whole = await extractPoints(source, planExtract(source.nodes, lod), lod)
      expect([got.readCopy, got.col, got.nrm]).toEqual([true, null, undefined])
      expect(got.pos).toBeInstanceOf(Float64Array)
      expect(Array.from(got.pos)).toEqual(Array.from(whole.pos))
      expect(got.attributes).toEqual(whole.attributes)
      expect(held - memory.pageHeld().bytes).toBe(25 * n)
    } finally {
      reset()
    }
  })

  it('are still read, and their files kept, once the cloud they were made from is removed', async () => {
    const { clouds, store } = await keptCloud()
    const source = { id: 's', kind: 'dense', count: 2, pos: null, keptInOctree: true, lod: { ...lod, points: 2 } }
    const [made] = clouds.value
    clouds.value = [source, { ...made, derived: true, basedOn: [{ id: 's', kind: 'dense', createdAt: null }] }]
    worker.readLodRun = async (input) => (await makeLodOps().readLodRun([input], {})).result
    try {
      clouds.value = clouds.value.filter((c) => c.id !== 's')
      await store.pruneLod()
      const keep = vi.mocked(pruneLodFiles).mock.lastCall[1]()
      expect([...keep].sort()).toEqual(['a.hier', 'a.lod'])
      expect(await store.withCloudPoints([clouds.value[0]], (of) => of(clouds.value[0]).count)).toBe(n)
    } finally {
      reset()
    }
  })

  // An octree of `n` positions read on three workers, for a cloud kept in it.
  async function keptCloud() {
    const octree = await memoryOctree({ count: n, pos }, { leafMax: 2000 })
    const lod = { ...octree.lod, dataFile: 'a.lod', hierarchyFile: 'a.hier' }
    worker.files = { 'a.lod': octree.files.data, 'a.hier': octree.files.hierarchy }
    worker.pool = 3
    return setup({ id: 'c', kind: 'dense', count: n, pos: null, lod, keptInOctree: true })
  }
  const reset = () => Object.assign(worker, { files: null, pool: 1, project: 'p1' })

  // Three runs on the pool; `end` answers them, or changes what they were read for.
  it.each([
    [
      'a worker fails: once every other run has ended',
      'Error',
      async (runs, ended) => {
        runs[0].reject(new Error('boom'))
        await nextTick()
        expect(ended()).toBe(false)
        runs[1].resolve()
        runs[2].resolve()
      },
    ],
    ['the run is cancelled', 'AbortError', (runs) => runs.forEach((r) => r.reject(abort()))],
    [
      'its project is closed meanwhile',
      'AbortError',
      (runs) => {
        worker.project = 'p2'
        runs.forEach((r) => r.resolve())
      },
    ],
    [
      'the cloud is replaced meanwhile',
      'AbortError',
      (runs, _, clouds) => {
        clouds.value = [{ ...clouds.value[0] }]
        runs.forEach((r) => r.resolve())
      },
    ],
  ])('are not handed on, and are let go, when %s', async (_, name, end) => {
    const runs = []
    worker.readLodRun = () => new Promise((resolve, reject) => runs.push({ resolve: () => resolve(null), reject }))
    try {
      const { clouds, store } = await keptCloud()
      const before = memory.pageHeld().bytes
      const use = vi.fn()
      let over = false
      const read = store.withCloudPoints([clouds.value[0]], use)
      read.catch(() => {}).finally(() => (over = true))
      await vi.waitFor(() => expect(runs).toHaveLength(3))
      // Held from before the arrays were made.
      expect(memory.pageHeld().bytes - before).toBe(12 * n + clouds.value[0].lod.dataBytes)
      await end(runs, () => over, clouds)
      await expect(read).rejects.toMatchObject({ name })
      expect(use).not.toHaveBeenCalled()
      expect(memory.pageHeld().bytes).toBe(before)
    } finally {
      reset()
    }
  })

  it('are refused, and nothing read, where they do not fit', async () => {
    worker.readLodRun = vi.fn()
    memory.setMemoryRuntime(() => ({ memBudgetBytes: 8 * n, ramBudgetBytes: 8 * n }))
    try {
      const { clouds, store } = await keptCloud()
      await expect(store.withCloudPoints([clouds.value[0]], vi.fn())).rejects.toThrow(/memory/)
      expect(worker.readLodRun).not.toHaveBeenCalled()
    } finally {
      memory.setMemoryRuntime(() => ({}))
      reset()
    }
  })

  // A computed cloud whose octree is built still holds the arrays it was made with.

  it('are the arrays of the cloud itself where it holds them, without a wait', () => {
    const imported = { id: 'c', kind: 'dense', imported: true, count: 2, pos: new Float32Array(6), lod }
    const { clouds, store } = setup(imported)
    let got = null
    store.withCloudPoints([clouds.value[0]], (pointsOf) => (got = pointsOf(clouds.value[0])))
    expect(got.pos).toBe(clouds.value[0].pos)
  })
})

describe('a computed dense cloud', () => {
  const computed = (extra) => ({
    id: 'c',
    name: 'Dense',
    kind: 'dense',
    createdAt: 5,
    count: 2,
    pos: new Float32Array(6),
    col: new Uint8Array(6),
    nrm: new Float32Array(6),
    ...extra,
  })
  // The store as a save sees it: whether the cloud still had its arrays.
  function kept() {
    const saved = []
    worker.run = new AbortController()
    worker.filesMissing = false
    worker.saved = (clouds) => saved.push(!!clouds[0].pos)
    worker.buildLod = vi.fn(async () => ({
      points: 2,
      nodeCount: 1,
      levels: 1,
      layout: { normals: true, attributes: [] },
      dataFile: 'c.lod',
      hierarchyFile: 'c.hier',
    }))
    return saved
  }
  // A later test's cloud is not built by this one's stand-in.
  const reset = () => Object.assign(worker, { filesMissing: true, saved: null, buildLod: null })

  it.each([
    ['is kept in its octree alone once that holds it', {}, true],
    ['is kept in its octree alone when it is an edit of such a cloud', { derived: true }, true],
    ['keeps its arrays when it was imported', { imported: true }, false],
    // As a merge with an import, or a cloud transformed or aligned: none is marked imported.
    ['keeps its arrays when its positions are doubles', { derived: true, pos: new Float64Array(6) }, false],
  ])('%s', async (_, extra, lets) => {
    const saved = kept()
    try {
      const { clouds, store } = setup(computed(extra))
      expect(await store.keepInOctree('c')).toBe(lets)
      expect(!clouds.value[0].pos).toBe(lets)
      expect(clouds.value[0].keptInOctree).toBe(lets || undefined)
      expect(clouds.value[0].nrm === undefined).toBe(lets)
      // Saved once, as it is kept: never with the arrays it has let go.
      expect(saved).toEqual(lets ? [false] : [])
      expect(worker.buildLod).toHaveBeenCalledTimes(lets ? 1 : 0)
    } finally {
      reset()
    }
  })

  // A selection is drawn on its points by their place in the arrays.
  it('keeps its arrays while a view holds them, and lets them go once it does not', async () => {
    const saved = kept()
    const letGo = holdCloudArrays()
    try {
      const { clouds, store } = setup(computed({ derived: true }))
      expect(await store.keepInOctree('c')).toBe(false)
      expect([clouds.value[0].pos?.length, !!clouds.value[0].lod]).toEqual([6, true])
      letGo()
      await nextTick()
      expect([clouds.value[0].pos, clouds.value[0].keptInOctree]).toEqual([null, true])
      expect(saved).toEqual([true, false])
    } finally {
      letGo()
      reset()
    }
  })

  // Its octree alone is selected on, so nothing is gained by holding its arrays.
  it('lets its arrays go under a hold where it is too large to be drawn whole', async () => {
    kept()
    const count = 200_000_000
    const build = worker.buildLod
    worker.buildLod = vi.fn(async () => ({ ...(await build()), points: count }))
    const letGo = holdCloudArrays()
    try {
      const { clouds, store } = setup(computed({ count }))
      expect(await store.keepInOctree('c')).toBe(true)
      expect(clouds.value[0].pos).toBeNull()
    } finally {
      letGo()
      reset()
    }
  })

  // The project is closed before the view lets the arrays go: it is saved with them and
  // the octree, which a later session does not take on trust.
  it('is kept in its octree after a reopen, where the project closed while a view held its arrays', async () => {
    kept()
    const letGo = holdCloudArrays()
    try {
      const first = setup(computed())
      await first.store.keepInOctree('c')
      const document = serializeCloud(first.clouds.value[0])
      first.clouds.value = []
      await nextTick()
      letGo()
      const reopened = deserializeCloud(document, () => 'c')
      expect([reopened.pos?.length, !!reopened.lod, reopened.keptInOctree]).toEqual([6, true, undefined])
      const { clouds } = setup({ id: 'none', kind: 'sparse' })
      clouds.value = [reopened]
      await vi.waitFor(() => expect(clouds.value[0].pos).toBeNull())
      expect(clouds.value[0].keptInOctree).toBe(true)
      expect(worker.buildLod).toHaveBeenCalledTimes(2)
    } finally {
      letGo()
      reset()
    }
  })

  // As after an earlier session whose build was cut off, or failed.
  it('that comes with its arrays is kept in its octree in the background, however small', async () => {
    const saved = kept()
    try {
      const { clouds } = setup({ id: 'none', kind: 'sparse' })
      clouds.value = [computed()]
      await vi.waitFor(() => expect(clouds.value[0].pos).toBeNull())
      expect(saved).toEqual([false])
    } finally {
      reset()
    }
  })

  // The mask is one answer a point of the arrays the view drew, in their order.
  it('takes a selection on the arrays it was drawn on, and refuses it once they are gone', async () => {
    const saved = kept()
    const drawn = Float32Array.from([1, 1, 1, 2, 2, 2])
    worker.editCloud = vi.fn(async ({ clouds: [c], settings }) => {
      expect(Object.keys(settings)).toEqual(['mask', 'keepSelected'])
      return { cloud: { kind: 'dense', count: 1, pos: c.pos.slice(3), col: null } }
    })
    try {
      const { clouds, store } = setup(computed({ pos: drawn }))
      const log = vi.fn()
      const edits = createCloudEdits({
        clouds,
        selectedCloudId: ref(null),
        reconStatus: ref('idle'),
        log,
        makeCloudId: () => 'edited',
        save: async () => {},
        withCloudPoints: store.withCloudPoints,
      })
      const settings = { mask: Uint8Array.of(0, 1), drawnOn: drawn, keepSelected: true }
      const made = await edits.editClouds({ mode: 'mask', sourceIds: ['c'], settings })
      // The points as drawn, not as the octree would order them.
      expect(worker.editCloud.mock.calls[0][0].clouds[0].pos).toEqual(drawn)
      expect(made.count).toBe(1)

      await store.keepInOctree('c')
      expect(clouds.value[0].pos).toBeNull()
      const again = { mask: Uint8Array.of(0, 1), drawnOn: drawn, keepSelected: true }
      expect(await edits.editClouds({ mode: 'mask', sourceIds: ['c'], settings: again })).toBeNull()
      expect(worker.editCloud).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('select again'), 'warn', 'Products')
      expect(saved.length).toBeGreaterThan(0)
    } finally {
      reset()
    }
  })

  // A build that fails leaves the cloud as it was: its users go on with its arrays.
  it.each([
    ['a computed cloud', {}],
    ['an edit of one', { derived: true }],
  ])('keeps the arrays of %s until a build that a Cancel took down has run again', async (_, extra) => {
    const saved = kept()
    const build = worker.buildLod
    const held = [] // whether the cloud had its arrays as each build began
    try {
      const { clouds, store } = setup(computed(extra))
      worker.buildLod = vi.fn(async (...args) => {
        held.push(!!clouds.value[0].pos)
        if (held.length === 1) throw abort()
        return build(...args)
      })
      expect(await store.keepInOctree('c')).toBe(true)
      expect(held).toEqual([true, true])
      expect(saved).toEqual([false])
    } finally {
      reset()
    }
  })

  it.each([
    ['a computed cloud', {}],
    ['an edit of one', { derived: true }],
  ])('shares the build of %s and its progress, and tries no more after a failure', async (_, extra) => {
    kept()
    let fail, report
    worker.buildLod = vi.fn(
      (_, { onProgress }) =>
        new Promise((_, reject) => {
          report = onProgress
          fail = reject
        }),
    )
    try {
      const { clouds, log, store } = setup(computed(extra))
      const first = store.buildCloudLod('c')
      const heard = vi.fn()
      const second = store.keepInOctree('c', heard)
      await vi.waitFor(() => expect(worker.buildLod).toHaveBeenCalled())
      report(1, 2, 'label', 0.5)
      expect(heard).toHaveBeenCalled()
      fail(new Error('no room'))
      expect([await first, await second]).toEqual([null, false])
      expect(await store.keepInOctree('c')).toBe(false)
      expect(worker.buildLod).toHaveBeenCalledOnce()
      expect(log).toHaveBeenCalledWith('Level of detail failed: no room', 'warn', 'Products')
      expect(clouds.value[0].pos).toHaveLength(6)
    } finally {
      reset()
    }
  })

  // The list's watcher starts the build before the dense run asks for it.
  it('gets its octree as the last part of the dense run, which a Cancel there leaves with its numbers', async () => {
    kept()
    let report, end
    worker.buildLod = vi.fn(
      (_, { onProgress }) =>
        new Promise((resolve) => {
          report = onProgress
          end = () => resolve({ points: 2, layout: { normals: true, attributes: [] }, dataFile: 'c.lod' })
        }),
    )
    worker.densify = vi.fn(async () => ({ cloud: computed(), summary: { mergeCell: 0.5 } }))
    try {
      const { clouds, store } = setup({ id: 'none', kind: 'sparse' })
      const denseSummary = ref({ mergeCell: 9 })
      const map = { uuid: 'a', width: 1, height: 1, depth: new Float32Array(1), cost: new Float32Array(1) }
      const run = createFusionRun({
        cancelled: (err) => err?.name === 'AbortError',
        denseSummary,
        depthMapInput: async () => ({ streamed: false, maps: [{ ...map, rgb: new Uint8Array(3) }] }),
        depthMaps: ref(new Map()),
        images: ref([]),
        log: vi.fn(),
        mainSparseCloud: ref({}),
        projects: { currentProjectId: 'p1', currentSceneType: null },
        reconStatus: ref('idle'),
        withRegion: (s) => s,
        upsertDenseCloud: (made) => {
          clouds.value.push({ ...computed(), ...made })
          return clouds.value.at(-1)
        },
        keepInOctree: store.keepInOctree,
        save: async () => {},
      })
      const bar = []
      const densify = run.densify({ position: 'own' }, (done, total, label, fraction) => bar.push(fraction))
      await vi.waitFor(() => expect(worker.buildLod).toHaveBeenCalled())
      // Heard once the run waits for the build: past the fusion's share of its bar.
      await vi.waitFor(() => {
        report(1, 2, 'label', 0.5)
        expect(bar.at(-1)).toBeGreaterThan(0.75)
      })
      worker.run.abort()
      await densify
      expect(denseSummary.value).toMatchObject({ mergeCell: 0.5 })
      expect(clouds.value.at(-1)).toMatchObject({ id: 'c', count: 2 })
      end()
      await vi.waitFor(() => expect(clouds.value.at(-1).pos).toBeNull())
    } finally {
      reset()
    }
  })
})

// The history holds the points an edit replaced as they were when it began.
describe('undo of a mask edit of a cloud whose arrays go while it runs', () => {
  it('puts them back', async () => {
    const pos = Float32Array.from([0, 0, 0, 1, 1, 1])
    const cloud = { id: 'd', name: 'Mine', kind: 'dense', derived: true, count: 2, pos }
    const { clouds, store } = setup(cloud)
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log: vi.fn(),
      save: async () => {},
      withCloudPoints: store.withCloudPoints,
    })
    worker.editCloud = async ({ clouds: [input] }) => {
      // As cloudLod.js release, when the background build ends meanwhile.
      Object.assign(clouds.value[0], { pos: null, lod, keptInOctree: true })
      return { cloud: { count: 2, pos: input.pos.slice() } }
    }
    const mask = { mask: new Uint8Array(2).fill(1), drawnOn: pos, keepSelected: false }
    await edits.editClouds({ mode: 'mask', sourceIds: ['d'], settings: mask })
    await edits.undoCloudEdit()
    expect(clouds.value[0].pos).toBe(pos)
  })
})

// Such an edit goes into a new octree. Undone and redone, its cloud must still have it,
// and the files must be held while only the history names them.
describe('undo and redo of a selection edit that went into an octree', () => {
  const layout = { offset: [0, 0, 0], scale: [1, 1, 1], colour: false, attributes: [] }
  // The store and the edits over one cloud, the workers' edit giving `points` of its two.
  function editing(extra, points = 1) {
    worker.filesMissing = false
    worker.transformLod = async ({ name }) => ({
      points,
      layout,
      dataFile: `${name}.lod`,
      hierarchyFile: `${name}.hier`,
    })
    const source = { id: 'c', name: 'Big', kind: 'dense', count: 2, pos: null, lod: { ...lod, layout }, ...extra }
    const { clouds, log, store } = setup(source)
    const edits = createCloudEdits({
      clouds,
      selectedCloudId: ref(null),
      reconStatus: ref('idle'),
      log,
      save: async () => {},
      editStreamedCloud: store.editStreamedCloud,
    })
    const mask = () =>
      edits.editClouds({ mode: 'mask', sourceIds: ['c'], settings: { selection: [{}], keepSelected: false } })
    return { clouds, log, edits, source, mask }
  }
  // What a copy of an earlier edit holds beside its points.
  const copy = {
    derived: true,
    createdAt: 1,
    note: 'trees cut',
    classifiedBy: 'ground',
    section: true,
    basedOn: [{ id: 's', kind: 'dense', createdAt: 1 }],
  }

  it.each([
    ['a streamed cloud', {}, 'x'],
    ['a cloud kept in its octree', { keptInOctree: true }, 'x'],
    // A copy of an earlier edit is refined: it stays the cloud it was.
    ['a copy of an earlier edit', copy, 'c'],
  ])('keeps the octree of the edit of %s', async (_, extra, id) => {
    const { clouds, edits, source, mask } = editing(extra)
    // What a view gets to draw: the edit in place of its source, never beside it, which would be
    // a new import to it and move the camera.
    const drawn = []
    const stop = watch(clouds, (list) => drawn.push(list.filter((c) => c.visible !== false).length), { deep: true })
    const shown = () => clouds.value.at(-1)
    try {
      await mask()
      stop()
      expect(new Set(drawn)).toEqual(new Set([1]))
      expect([shown().id, shown().count]).toEqual([id, 1])
      const made = shown().lod
      expect(made.dataFile).not.toBe(source.lod.dataFile)
      if (id === 'c') {
        expect(clouds.value).toHaveLength(1)
        const { name, note, classifiedBy, section, basedOn } = shown()
        expect({ name, note, classifiedBy, section, basedOn }).toEqual({
          name: 'Big',
          note: copy.note,
          classifiedBy: copy.classifiedBy,
          section: true,
          basedOn: copy.basedOn,
        })
        // A new generation: what was made from the points before is outdated.
        expect(shown().createdAt).toBeGreaterThan(1)
        // Set after the edit, and left by undo and redo.
        shown().name = 'Renamed'
      }
      await edits.undoCloudEdit()
      expect(clouds.value.map((c) => [c.id, c.count, c.lod.dataFile])).toEqual([['c', 2, source.lod.dataFile]])
      if (id === 'c') expect([shown().name, shown().createdAt]).toEqual(['Renamed', 1])
      expect(edits.heldLodFiles()).toEqual([made.dataFile, made.hierarchyFile])
      await edits.redoCloudEdit()
      expect([shown().id, shown().lod, shown().keptInOctree]).toEqual([id, made, extra.keptInOctree])
      if (id === 'c') expect(shown().name).toBe('Renamed')
    } finally {
      worker.filesMissing = true
    }
  })

  it.each([
    ['a cloud kept in its octree', { keptInOctree: true }],
    ['a copy of an earlier edit', { ...copy, style: { ramp: 'viridis' } }],
  ])('shows the classes after an assignment on %s, as on a cloud in memory', async (_, extra) => {
    const { clouds, edits } = editing(extra)
    try {
      const settings = { selection: [{}], classValue: 6 }
      await edits.editClouds({ mode: 'classify', sourceIds: ['c'], settings })
      expect(clouds.value.at(-1).style).toEqual({ ...extra.style, field: 'attribute:classification' })
    } finally {
      worker.filesMissing = true
    }
  })

  it.each([
    ['a cloud kept in its octree', { keptInOctree: true }],
    ['a copy of an earlier edit', copy],
  ])('changes nothing where the edit of %s would leave no point', async (_, extra) => {
    const { clouds, log, edits, source, mask } = editing(extra, 0)
    try {
      expect(await mask()).toBeNull()
      expect(clouds.value.map((c) => [c.id, c.count, c.lod.dataFile, c.visible])).toEqual([
        ['c', 2, source.lod.dataFile, undefined],
      ])
      expect(log).toHaveBeenCalledWith(expect.stringContaining('the result is empty'), 'warn', 'Products')
      expect(edits.cloudHistory.value).toEqual({ undo: null, redo: null })
    } finally {
      worker.filesMissing = true
    }
  })
})

describe('openCloudLod with unreadable octree files', () => {
  it('drops the octree of a resident cloud so it is drawn whole and rebuilt', async () => {
    const { clouds, log, store } = setup({
      id: 'c',
      name: 'Big',
      kind: 'dense',
      count: 2,
      pos: new Float32Array(6),
      lod,
    })
    expect(await store.openCloudLod(clouds.value[0])).toBe(null)
    expect('lod' in clouds.value[0]).toBe(false)
    expect(clouds.value[0].id).toBe('c')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be read'), 'warn', 'Products')
  })

  it('keeps the octree of a streamed cloud, which has nothing else', async () => {
    const { clouds, store } = setup({ id: 'c', name: 'Big', kind: 'dense', count: 2, pos: null, streamed: true, lod })
    expect(await store.openCloudLod(clouds.value[0])).toBe(null)
    expect(clouds.value[0].lod).toEqual(lod)
  })
})

describe('a read of the octree of a cloud that has none yet', () => {
  const big = () => ({ id: 'c', name: 'Big', kind: 'dense', count: 2, pos: new Float32Array(6) })
  // A build that ends when the test says so.
  function pendingBuild() {
    let finish
    worker.buildLod = vi.fn(() => new Promise((resolve) => (finish = resolve)))
    worker.extractLod = vi.fn(async () => ({ cloud: { count: 2 } }))
    worker.filesMissing = false
    worker.run = new AbortController()
    return () => finish(lod)
  }

  it('waits for the build that is running, and says so meanwhile', async () => {
    const finish = pendingBuild()
    const { clouds, store } = setup(big())
    const background = store.buildCloudLod('c')
    const labels = []
    const read = store.extractCloudPoints(clouds.value[0], {}, (_d, _t, label) => labels.push(label.key))
    await vi.waitFor(() => expect(worker.buildLod).toHaveBeenCalled())
    expect(lodWait.value).toEqual({ cloudId: 'c', name: 'Big', points: 2 })
    expect(labels).toEqual(['progress.label.buildingOctree'])
    expect(worker.extractLod).not.toHaveBeenCalled()
    finish()
    await background
    expect(await read).toEqual({ cloud: { count: 2 } })
    expect(worker.buildLod).toHaveBeenCalledTimes(1)
    expect(lodWait.value).toBe(null)
  })

  it('stops at a Cancel given during the wait, and the build goes on', async () => {
    const finish = pendingBuild()
    const { clouds, log, store } = setup(big())
    const read = store.extractCloudPoints(clouds.value[0])
    await vi.waitFor(() => expect(worker.buildLod).toHaveBeenCalled())
    // The pool leaves this job alone when a run is cancelled (computeClient.js).
    expect(worker.buildLod.mock.calls[0][1].background).toBe(true)
    worker.run.abort(abort())
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker.extractLod).not.toHaveBeenCalled()
    expect(lodWait.value).toBe(null)
    expect(clouds.value[0].lod).toBeUndefined()
    finish()
    await vi.waitFor(() => expect(clouds.value[0].lod?.points).toBe(2))
    expect(log.mock.calls.filter(([, level]) => level === 'error')).toEqual([])
    // The next read finds it.
    worker.run = new AbortController()
    expect(await store.extractCloudPoints(clouds.value[0])).toEqual({ cloud: { count: 2 } })
    expect(worker.buildLod).toHaveBeenCalledTimes(1)
  })

  it('starts the build over when a Cancel took down the worker it shared with a run', async () => {
    pendingBuild()
    worker.buildLod = vi.fn(async () => lod)
    worker.buildLod.mockRejectedValueOnce(abort())
    const { clouds, log, store } = setup(big())
    await store.buildCloudLod('c')
    expect(worker.buildLod).toHaveBeenCalledTimes(2)
    expect(clouds.value[0].lod?.points).toBe(2)
    expect(log.mock.calls.filter(([, level]) => level === 'error')).toEqual([])
  })
})

describe('a hold on octree builds', () => {
  // A cloud big enough for the background build (its arrays are only copied, never read).
  const cloudOf = (id) => ({ id, name: id, kind: 'dense', count: LOD_MIN_POINTS, pos: new Float32Array(6) })
  // Builds that end when the test says so, or when their signal gives them up; `events`
  // is what happened in order.
  function fakeBuilds() {
    const events = []
    const open = new Map() // cloud id → finish
    worker.buildLod = vi.fn(({ name }, { signal }) => {
      if (signal.aborted) return Promise.reject(signal.reason) // (as computeClient.js)
      const id = name.slice(0, name.lastIndexOf('-'))
      events.push(`build ${id}`)
      return new Promise((resolve, reject) => {
        open.set(id, () => resolve(lod))
        signal.addEventListener('abort', () => {
          events.push(`stop ${id}`)
          open.delete(id)
          reject(signal.reason)
        })
      })
    })
    worker.extractLod = vi.fn(async () => ({ cloud: { count: 2 } }))
    worker.filesMissing = false
    worker.run = new AbortController()
    removeLodBuildFiles.mockClear()
    const finish = async (id) => {
      await vi.waitFor(() => expect(open.has(id)).toBe(true))
      open.get(id)()
      open.delete(id)
    }
    return { events, finish }
  }
  async function add(clouds, ...ids) {
    for (const id of ids) clouds.value.push(cloudOf(id))
    await nextTick()
  }
  const built = (clouds, id) => vi.waitFor(() => expect(clouds.value.find((c) => c.id === id).lod?.points).toBe(2))
  // A step that stands until the test ends it.
  function step(events, name) {
    let done, fail
    const run = () => {
      events.push(name)
      return new Promise((resolve, reject) => ((done = resolve), (fail = reject)))
    }
    return { run, done: () => done(name), fail: () => fail(new Error(name)) }
  }

  it.each([
    ['ends', (s) => s.done()],
    ['throws', (s) => s.fail()],
  ])('keeps a build that has not started waiting until the step %s', async (_, end) => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const dem = step(events, 'step')
    const running = store.withLodBuildsHeld(dem.run).catch(() => 'threw')
    await add(clouds, 'a')
    expect(events).toEqual(['step'])
    end(dem)
    await running
    await finish('a')
    await built(clouds, 'a')
    expect(events).toEqual(['step', 'build a'])
  })

  it('stops a running build, removes its files before the step, and builds it again after', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, log, store } = setup({ id: 'none', kind: 'mesh' })
    await add(clouds, 'a')
    const dem = step(events, 'step')
    const running = store.withLodBuildsHeld(dem.run)
    await vi.waitFor(() => expect(events).toContain('step'))
    expect(events).toEqual(['build a', 'stop a', 'step'])
    expect(removeLodBuildFiles).toHaveBeenCalledWith('p1', expect.stringMatching(/^a-/))
    dem.done()
    expect(await running).toBe('step')
    await finish('a')
    await built(clouds, 'a')
    expect(log.mock.calls.filter(([, level]) => level === 'error')).toEqual([])
  })

  it('copies the points only for a build that goes on: a step that starts at once stops it before', async () => {
    const { finish } = fakeBuilds()
    const { clouds, store } = setup(cloudOf('a'))
    const slice = vi.spyOn(clouds.value[0].pos, 'slice')
    const octree = store.buildCloudLod('a')
    await store.withLodBuildsHeld(async () => {})
    await finish('a')
    expect((await octree)?.points).toBe(2)
    expect(slice).toHaveBeenCalledTimes(1)
    expect(worker.buildLod).toHaveBeenCalledTimes(1)
    const [{ cloud }, { transfer }] = worker.buildLod.mock.calls[0]
    expect(cloud.pos).not.toBe(clouds.value[0].pos)
    expect(transfer).toContain(cloud.pos)
  })

  it.each([
    ['is running', false],
    ['has not started', true],
  ])('builds the cloud a step reads when its build %s, and no other', async (_, heldFirst) => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const release = heldFirst ? holdLodBuilds() : null
    await add(clouds, 'a', 'b')
    const read = store.withLodBuildsHeld(() => store.extractCloudPoints(clouds.value.find((c) => c.id === 'a')), {
      reads: 'a',
    })
    await finish('a')
    expect(await read).toEqual({ cloud: { count: 2 } })
    expect(events).toEqual(['build a'])
    release?.()
    await finish('b')
    await built(clouds, 'b')
  })

  it('lets the build of a cancelled read go on, and holds nothing afterwards', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const release = holdLodBuilds()
    await add(clouds, 'a')
    const read = store.withLodBuildsHeld(() => store.extractCloudPoints(clouds.value.find((c) => c.id === 'a')), {
      reads: 'a',
    })
    await vi.waitFor(() => expect(events).toEqual(['build a']))
    worker.run.abort(abort())
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    await finish('a')
    await built(clouds, 'a')
    release()
    await add(clouds, 'b')
    await finish('b')
    expect(events).toEqual(['build a', 'build b'])
  })

  it('keeps an export waiting for its octree until the step has ended, though the step is cancelled', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    await add(clouds, 'a')
    const octree = store.buildCloudLod('a')
    const mesh = step(events, 'step')
    const running = store.withLodBuildsHeld(mesh.run).catch(() => 'threw')
    // One that asks during the step waits as well.
    const later = store.buildCloudLod('a')
    await vi.waitFor(() => expect(events).toContain('step'))
    worker.run.abort(abort())
    await nextTick()
    expect(events).toEqual(['build a', 'stop a', 'step'])
    mesh.fail()
    await running
    await finish('a')
    expect((await octree)?.points).toBe(2)
    expect((await later)?.points).toBe(2)
    expect(events).toEqual(['build a', 'stop a', 'step', 'build a'])
  })

  it('passes the build of the cloud a step reads during that step alone', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const release = holdLodBuilds()
    await add(clouds, 'a')
    const read = store.withLodBuildsHeld(() => store.extractCloudPoints(clouds.value.find((c) => c.id === 'a')), {
      reads: 'a',
    })
    await finish('a')
    await read
    // An edit leaves another cloud under the same id, with no octree.
    clouds.value = clouds.value.map((c) => (c.id === 'a' ? cloudOf('a') : c))
    await nextTick()
    const mesh = step(events, 'step')
    const running = store.withLodBuildsHeld(mesh.run)
    await vi.waitFor(() => expect(events).toContain('step'))
    mesh.done()
    await running
    await nextTick()
    expect(events).toEqual(['build a', 'step'])
    release()
    await finish('a')
    await built(clouds, 'a')
  })

  it('does not start a step cancelled while the build stops', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    await add(clouds, 'a')
    let removed
    removeLodBuildFiles.mockImplementationOnce(() => new Promise((resolve) => (removed = resolve)))
    const running = store.withLodBuildsHeld(async () => events.push('step'))
    running.catch(() => {})
    await vi.waitFor(() => expect(removed).toBeDefined())
    worker.run.abort(abort())
    removed(true)
    await expect(running).rejects.toMatchObject({ name: 'AbortError' })
    await finish('a')
    await built(clouds, 'a')
    expect(events).toEqual(['build a', 'stop a', 'build a'])
  })

  it('stops the build of a cloud another one replaces under its id, and builds only the new one', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, log, store } = setup({ id: 'none', kind: 'mesh' })
    await add(clouds, 'a')
    await vi.waitFor(() => expect(events).toEqual(['build a']))
    const old = store.buildCloudLod('a')
    clouds.value.splice(1, 1, cloudOf('a'))
    // A step that reads the new cloud: its hold passes the build under this id.
    const read = store.withLodBuildsHeld(() => store.extractCloudPoints(clouds.value[1]), { reads: 'a' })
    expect(await old).toBe(null)
    await vi.waitFor(() => expect(events.filter((e) => e === 'build a')).toHaveLength(2))
    await finish('a')
    await read
    expect(events.sort()).toEqual(['build a', 'build a', 'stop a'])
    expect(removeLodBuildFiles).toHaveBeenCalledOnce()
    expect(log.mock.calls.filter(([m]) => /stopped for a processing step|failed/.test(m))).toEqual([])
  })

  it('lets a caller that builds an octree itself wait for every step, and for nothing without one', async () => {
    const { events } = fakeBuilds()
    const { store } = setup({ id: 'a', kind: 'mesh' })
    expect(store.whenLodMayBuild('a')).toBe(null)
    const first = step(events, 'first'),
      second = step(events, 'second')
    const one = store.withLodBuildsHeld(first.run)
    const wait = store.whenLodMayBuild('a').then(() => events.push('export'))
    const two = store.withLodBuildsHeld(second.run)
    first.done()
    await one
    await nextTick()
    expect(events).toEqual(['first', 'second'])
    second.done()
    await Promise.all([two, wait])
    expect(events).toEqual(['first', 'second', 'export'])
  })

  it('waits for every hold: a second step started at once', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const first = step(events, 'first'),
      second = step(events, 'second')
    const one = store.withLodBuildsHeld(first.run)
    const two = store.withLodBuildsHeld(second.run)
    await add(clouds, 'a')
    first.done()
    await one
    expect(events).toEqual(['first', 'second'])
    second.done()
    await two
    await finish('a')
    await built(clouds, 'a')
  })

  it('leaves no build between the stages of a workflow, and one after it', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const state = ref({ cloud: true, dense: true, depthMaps: true })
    const runner = useWorkflowRunner({
      state,
      runAutomated: (type) =>
        store.withLodBuildsHeld(async () => {
          events.push(type)
          // The dense cloud arrives while the workflow runs: its build waits.
          if (type === 'gen-dem') await add(clouds, 'a')
          state.value = { ...state.value, dem: true, ortho: true, mesh: true }
        }),
      openInteractive: vi.fn(),
      recordRun: vi.fn(),
    })
    const workflow = createWorkflow('Products', ['gen-dem', 'gen-ortho', 'gen-mesh'])
    workflow.defaults.warningPolicy = 'continue'
    workflow.defaults.reusePolicy = 'rerun'
    expect(await runner.start(workflow)).toBe(true)
    await finish('a')
    await built(clouds, 'a')
    expect(events).toEqual(['gen-dem', 'gen-ortho', 'gen-mesh', 'build a'])
  })

  it('builds while a workflow waits for the user, and after its last product stage', async () => {
    const { events, finish } = fakeBuilds()
    const { clouds, store } = setup({ id: 'none', kind: 'mesh' })
    const runner = useWorkflowRunner({
      state: ref({ images: true, matches: true, sparse: true, cloud: true, dense: true, dem: true }),
      runAutomated: async (type) => {
        if (type === 'reconstruct') await add(clouds, 'a')
        if (type === 'gen-dem') await store.withLodBuildsHeld(async () => {})
        events.push(type)
        // The workflow is still running when the octree is there.
        if (type === 'filter-cloud') {
          await finish('a')
          await built(clouds, 'a')
        }
      },
      openInteractive: vi.fn(),
      recordRun: vi.fn(),
    })
    const workflow = createWorkflow('Pause', ['reconstruct', 'georeference', 'gen-dem', 'filter-cloud'])
    workflow.defaults.warningPolicy = 'continue'
    workflow.defaults.reusePolicy = 'rerun'
    const run = runner.start(workflow)
    await vi.waitFor(() => expect(events).toEqual(['reconstruct', 'build a']))
    expect(runner.pause.value?.kind).toBe('interactive')
    runner.respond('continue')
    expect(await run).toBe(true)
    expect(events.slice(0, 4)).toEqual(['reconstruct', 'build a', 'stop a', 'gen-dem'])
    expect(events.slice(4).sort()).toEqual(['build a', 'filter-cloud'])
  })
})

describe('an edit of a streamed cloud, tile by tile', () => {
  const GiB = 1024 ** 3
  const fit = Math.floor(GiB / 2 / 160) // 3.4 M points
  // The points of the cloud, the size of its tiles and whether a smaller size is said.
  it.each([
    ['in a large budget', 12, 20e6, 6e6, false],
    ['in one that does not hold a tile for each worker', 2, 20e6, 6e6, false],
    ['in one that does not hold a tile', 0.5, 20e6, fit, true],
    ['in one that holds the whole cloud', 0.5, 3e6, fit, false],
    ['in one that holds every tile the cloud is cut into anyway', 0.5, 6.4e6, fit, false],
  ])('cuts the same tiles on any number of workers %s', async (_, gb, points, tilePoints, said) => {
    worker.filesMissing = false
    const cloudLod = {
      ...lod,
      points,
      bounds: { min: [0, 0, 0], max: [10_000, 5_000, 50] },
      layout: { attributes: [] },
    }
    const plan = (mode, settings, size) => planTiledEdit(cloudLod, null, mode, settings, { tilePoints: size })
    worker.planLodEdit = vi.fn(async ({ mode, settings, tilePoints: size }) => plan(mode, settings, size))
    // As far as this goes: what the first tile runs with.
    let cut
    const stop = (tiles) => {
      cut ??= tiles
      throw new Error('planned')
    }
    worker.editLodTile = vi.fn(async (input) => stop(input.plan.tiles))
    worker.transformLod = vi.fn(async ({ mode, settings }) => stop(plan(mode, settings, settings.tilePoints).tiles))
    const want = plan('classify-ground', {}, tilePoints).tiles
    for (const pool of [1, 2, 8]) {
      worker.pool = pool
      cut = null
      toasts.value = []
      const { clouds, store } = setup({ id: 'c', kind: 'dense', count: points, pos: null, lod: cloudLod })
      const step = memory.openStep('classify', { memBudgetBytes: gb * GiB, ramBudgetBytes: gb * GiB })
      const edit = store.editStreamedCloud(clouds.value[0], { mode: 'classify-ground', settings: step.settings })
      await expect(edit).rejects.toThrow('planned')
      step.release()
      expect(cut).toEqual(want)
      expect(toasts.value.map((t) => t.detail.params.change.key)).toEqual(said ? ['memory.change.cloudTiles'] : [])
    }
  })
})

describe('the memory of an octree build', () => {
  const GiB = 1024 ** 3
  const budget = (gb) => ({ memBudgetBytes: gb * GiB, ramBudgetBytes: gb * GiB, memCapacityBytes: gb * GiB })
  // A build of `n` chunks of a million points each, held open until the test ends them.
  function start(n, gb) {
    memory.setMemoryRuntime(() => budget(gb))
    worker.pool = 8
    const open = []
    const done = []
    worker.buildLod = vi.fn(async () => ({
      pooled: { chunks: Array.from({ length: n }, (_, i) => ({ key: [1, i, 0, 0], count: 1e6 })) },
      extra: {},
    }))
    worker.buildLodChunk = vi.fn(
      ({ index }) => new Promise((resolve) => open.push(() => (done.push(index), resolve({ entries: [], roots: [] })))),
    )
    worker.finishLodPool = vi.fn(async () => lod)
    const { store } = setup({ id: 'a', kind: 'dense', count: 2, pos: new Float32Array(6) })
    const build = store.buildCloudLod('a')
    return { open, done, build }
  }
  const chunkBytes = 1e6 * 150
  const end = async (open) => {
    open.shift()()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it.each([
    ['every worker where the budget has room', 10, 8],
    ['the workers that fit', 2, 5], // 0.8 GB for a step, and for the build
    ['one worker where nothing is free', 1, 1],
  ])('builds on %s, over the same chunks', async (_, gb, atOnce) => {
    const { open, done, build } = start(12, gb)
    await vi.waitFor(() => expect(open).toHaveLength(atOnce))
    expect(memory.ledger.used() - 24).toBeCloseTo(atOnce * chunkBytes, -3)
    while (done.length < 12) await end(open)
    expect(await build).toBe(lod)
    expect(worker.finishLodPool.mock.calls[0][0].parts.map((p) => p.index)).toEqual([...Array(12).keys()])
    expect(memory.ledger.used()).toBe(0)
  })

  it('gives its memory back to a step that starts, whose allowance it does not lower', async () => {
    const { open, done, build } = start(30, 5)
    await vi.waitFor(() => expect(open).toHaveLength(8))
    memory.registerHolder('test', () => ({ bytes: 2 * GiB }))
    const step = memory.openStep('dense', budget(5))
    expect(step.ramBytes).toBe(2 * GiB)
    for (let i = 0; i < 8; i++) await end(open)
    expect(open).toHaveLength(1)
    // The step ends: the next chunks go to every worker again.
    step.release()
    await end(open)
    expect(open).toHaveLength(8)
    memory.registerHolder('test', () => ({ bytes: 0 }))
    while (done.length < 30) await end(open)
    await build
  })
})
