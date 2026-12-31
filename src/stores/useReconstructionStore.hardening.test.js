import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectsStore } from './useProjectsStore.js'
import { useReconstructionStore } from './useReconstructionStore.js'
import { useImagesStore } from './useImagesStore.js'
import { useSensorsStore } from './useSensorsStore.js'
import * as workers from '../workers/computeClient.js'
import * as opfs from '../utils/opfs.js'
import { forgetRuns } from '../utils/opfs/runs.js'
import {
  discardAllPersistenceFailures,
  flushPersistence,
  persistenceFailures,
  retryPersistence,
} from '../utils/persistence.js'
import { memoryDirectory, storageNavigator } from './testOpfs.js'
import { isSharedArray } from '../core/bigArray.js'
import { packReconstructionResult } from '../core/sfm/resultCodec.js'
import { SparsePoints } from '../core/sfm/sparsePoints.js'
import { planDepthRun } from '../core/dense/depthMap.js'
import { cloudToLasParts, parseLas } from '../core/io/las.js'
import { emptyFilterTotals } from '../core/dense/mvs.js'
import { buildLocalFrame } from '../core/products/projection.js'
import { shownToasts as toasts } from '../composables/toasts.testutil.js'
import { useLog } from '../composables/useLog.js'
import { render } from '../core/i18n/index.js'
import * as preflight from '../core/dense/depthPreflight.js'
import * as prefs from '../utils/localPrefs.js'
import * as adapters from '../workers/gpu/deviceAdapter.js'
import { _resetFlagsForTests, setTuningOverride } from './tuningOverrides.js'
import { DENSE_TUNING } from '../core/tuning.js'
import { _resetGpuForTests } from './gpuStep.js'
import { cloudFileBlob } from '../composables/exports/clouds.js'
import { useCloudToolRequests } from '../composables/useCloudToolRequests.js'
import * as downloads from '../utils/download.js'
import { memoryOctree } from '../core/lod/octree.testutil.js'
import { makeLodOps } from '../workers/ops/lod.js'

// A pool of several workers on every computer: with a single one a step makes its whole product
// in one call, which is another one.
vi.mock('../workers/computeClient.js', async (importOriginal) => ({ ...(await importOriginal()), POOL_SIZE: 4 }))

it('stages DEM points as a disposable transferable buffer without detaching the source', async () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  const pos = new Float64Array([7000000.01, 500000.01, 10, 7000000.02, 500000.02, 11])
  store.importCloud({ count: 2, pos }, 'survey.las')
  const generate = vi.spyOn(workers, 'generateDem').mockImplementation(async (input, options) => {
    expect(input.points.pos).toBeInstanceOf(Float64Array)
    expect(input.points.pos).toEqual(pos)
    expect(input.points.pos.buffer).not.toBe(pos.buffer)
    // A copy in shared memory where the pool may split the DEM (posted, never
    // transferred), else a plain one the worker takes by transfer.
    const shared = isSharedArray(input.points.pos)
    expect(options.transfer).toEqual(shared ? [] : [input.points.pos.buffer])
    expect(input.settings.demShares > 1).toBe(shared)
    // Exercise actual transfer semantics, as postMessage would in the browser.
    structuredClone(input, { transfer: options.transfer })
    return { width: 1, height: 1, data: new Float32Array([10]), mask: new Uint8Array([1]) }
  })
  await store.generateDem({ crs: 'local' })
  expect(generate).toHaveBeenCalledOnce()
  expect(store.reconStatus).toBe('done')
  expect(pos.byteLength).toBe(48)
  expect(store.clouds[0].pos[0]).toBe(7000000.01)
  generate.mockRestore()
})

it.each([
  ['fails', new Error('out of memory'), 'error'],
  ['is cancelled', Object.assign(new Error('DEM cancelled'), { name: 'AbortError' }), 'idle'],
])('keeps the DEM there was when a rebuild %s', async (_, error, status) => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  store.importCloud({ count: 2, pos: new Float64Array([0, 0, 1, 1, 1, 2]) }, 'survey.las')
  const dem = { id: 'd1', kind: 'dem', width: 1, height: 1, gsd: 1, data: new Float32Array(1), crs: 'local' }
  store.rasterProducts = [dem]
  const generate = vi.spyOn(workers, 'generateDem').mockRejectedValue(error)
  await store.generateDem({ crs: 'local', replaceMain: true })
  expect(generate).toHaveBeenCalledOnce()
  expect(store.rasterProducts.map((p) => p.id)).toEqual(['d1'])
  expect(store.reconStatus).toBe(status)
  generate.mockRestore()
})

it('puts a computed product on the map unless it has no preview, whatever its frame', async () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  const base = {
    id: 'd1',
    kind: 'dem',
    width: 2,
    height: 2,
    gsd: 1,
    originX: 0,
    originY: 2,
    data: new Float32Array(4),
    previewUrl: 'data:x',
  }
  store.rasterProducts = [{ ...base, crs: 'local', previewUrl: null }]
  expect(store.setProductVisible('d1', true)).toBe(false)
  expect(store.productLayers.d1).toBeUndefined()
  // A local-frame product may be requested: the model-frame map can place it.
  store.rasterProducts = [{ ...base, crs: 'local' }]
  expect(store.setProductVisible('d1', true)).toBe(true)
  store.setProductOpacity('d1', 0.3)
  expect(store.productLayers.d1).toEqual({ visible: true, opacity: 0.3 })
  // Hiding is always allowed, even once the product could no longer be placed.
  store.rasterProducts = [{ ...base, crs: 'local', previewUrl: null }]
  expect(store.setProductVisible('d1', false)).toBe(true)
  expect(store.productLayers.d1.visible).toBe(false)
})

it('puts a first-built product on the map, and a rebuild after removal again', async () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  const dem = {
    id: 'd1',
    kind: 'dem',
    width: 2,
    height: 2,
    gsd: 1,
    originX: 0,
    originY: 2,
    data: new Float32Array(4),
    previewUrl: 'data:x',
    crs: 'local',
  }
  store.rasterProducts = [dem]
  await nextTick()
  expect(store.productLayers.d1).toEqual({ visible: true, opacity: 1 })
  // Taken off the map, a rebuild in place keeps it off.
  store.setProductVisible('d1', false)
  store.rasterProducts = [{ ...dem }]
  await nextTick()
  expect(store.productLayers.d1.visible).toBe(false)
  // Removed, its layer state goes with it, and the next build is on the map again.
  expect(await store.removeProduct('d1')).toBe(true)
  expect(store.productLayers.d1).toBeUndefined()
  store.rasterProducts = [{ ...dem }]
  await nextTick()
  expect(store.productLayers.d1).toEqual({ visible: true, opacity: 1 })
})

it('a new main DEM takes the map place of the one before, which stays listed', async () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  const dem = {
    id: 'd1',
    kind: 'dem',
    width: 2,
    height: 2,
    gsd: 1,
    originX: 0,
    originY: 2,
    data: new Float32Array(4),
    previewUrl: 'data:x',
    crs: 'local',
    createdAt: 1,
  }
  store.rasterProducts = [dem]
  await nextTick()
  store.setProductOpacity('d1', 0.4)
  // A second build is the main one: it goes on at the first one's opacity, which leaves.
  store.rasterProducts = [dem, { ...dem, id: 'd2', createdAt: 2 }]
  await nextTick()
  expect(store.dem.id).toBe('d2')
  expect(store.productLayers.d2).toEqual({ visible: true, opacity: 0.4 })
  expect(store.productLayers.d1.visible).toBe(false)
  // Either one can be on the map, main or not.
  expect(store.setProductVisible('d1', true)).toBe(true)
  expect(store.productLayers.d1.visible).toBe(true)
  expect(store.productLayers.d2.visible).toBe(true)
})

it('adds a rebuilt DEM beside the old one as the main one, or replaces the main one', async () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  store.importCloud({ count: 2, pos: new Float64Array([0, 0, 1, 1, 1, 2]) }, 'survey.las')
  const generate = vi
    .spyOn(workers, 'generateDem')
    .mockResolvedValue({ width: 1, height: 1, data: new Float32Array([1]), mask: new Uint8Array([1]) })
  await store.generateDem({ crs: 'local' })
  await store.generateDem({ crs: 'local' })
  expect(store.rasterProducts.map((p) => p.name)).toEqual(['DEM', 'DEM 2'])
  expect(store.dem.name).toBe('DEM 2')
  // Built on the imported cloud, which has not changed: neither is outdated.
  expect(store.productStatus(store.rasterProducts[0]).outdated).toBe(false)
  store.setMainProduct(store.rasterProducts[0].id)
  expect(store.dem.name).toBe('DEM')
  // Replace puts the new one in the main one's place, under its name and id.
  const id = store.dem.id
  await store.generateDem({ crs: 'local', replaceMain: true })
  expect(store.rasterProducts.map((p) => p.name)).toEqual(['DEM', 'DEM 2'])
  expect(store.dem.id).toBe(id)
  // Removing the main one hands the role to the newest one left.
  await store.removeProduct(id)
  expect(store.dem.name).toBe('DEM 2')
  generate.mockRestore()
})

it('remembers which listed layers the Layers panel hides', () => {
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  store.setMapLayerHidden('product:dem', true)
  store.setMapLayerHidden('vector:a', true)
  store.setMapLayerHidden('product:dem', true)
  expect(store.mapHidden).toEqual(['product:dem', 'vector:a'])
  store.setMapLayerHidden('product:dem', false)
  expect(store.mapHidden).toEqual(['vector:a'])
})

it('keeps an unreadable saved model on disk instead of saving an empty one over it', async () => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'unreadable'
  const store = useReconstructionStore()
  const spies = [
    vi.spyOn(opfs, 'loadReconstruction').mockRejectedValue(new Error('Incomplete saved reconstruction')),
    vi.spyOn(opfs, 'loadProducts').mockResolvedValue([]),
    vi.spyOn(opfs, 'loadDepthIndex').mockResolvedValue(null),
  ]
  const save = vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} })
  await store.restore({ projectId: 'unreadable' })
  expect(store.clouds).toEqual([])
  // A metadata change on the empty session must not reach the writer…
  store.setProductOpacity('dem', 0.5)
  await Promise.resolve()
  expect(save).not.toHaveBeenCalled()
  // …but real content does replace the unreadable document.
  store.importCloud({ count: 1, pos: new Float64Array([1, 2, 3]) }, 'survey.las')
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  for (const spy of [...spies, save]) spy.mockRestore()
})

it('saves nothing while a rerun has released the model, and reads the saved one back when no model lands', async () => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'big'
  const store = useReconstructionStore()
  const points = SparsePoints.fromRecords([
    {
      x: 0,
      y: 0,
      z: 5,
      views: [
        ['a', 0],
        ['b', 0],
      ],
    },
    {
      x: 1,
      y: 0,
      z: 5,
      views: [
        ['a', 1],
        ['b', 1],
      ],
    },
  ])
  const cam = (tx) => ({ R: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [tx, 0, 0], K: { f: 1000, cx: 500, cy: 500 } })
  const cameras = new Map([
    ['a', cam(0)],
    ['b', cam(1)],
  ])
  store.clouds = [{ id: 's1', kind: 'sparse', name: 'Sparse cloud', createdAt: 1, cameras, points }]
  store.mainSparseId = 's1'
  // (A georeference without matching evidence is dropped by its own watcher; the run
  // summary is released and restored the same way.)
  store.summary = { cameras: 2, points: 2 }
  // What a save writes is what the reload reads back.
  let saved = null
  const save = vi.spyOn(opfs, 'saveReconstruction').mockImplementation(async (_id, doc) => {
    // Only the first save, the model on disk; the release must never reach here.
    saved ??= doc
    return { ok: true, files: {} }
  })
  const spies = [
    vi.spyOn(opfs, 'loadReconstruction').mockImplementation(async () => saved),
    vi.spyOn(opfs, 'loadProducts').mockResolvedValue([]),
    vi.spyOn(opfs, 'loadDepthIndex').mockResolvedValue(null),
  ]
  store.setCloudVisible('s1', true)
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  save.mockClear()

  expect(store.releaseReplaceableModelForRerun().released).toBe(true)
  expect(store.clouds[0].cameras.size).toBe(0)
  expect(store.summary).toBeNull()
  // An ordinary action while the placeholder stands must not write it over the model.
  store.setCloudVisible('s1', false)
  store.renameCloud('s1', 'Renamed')
  await new Promise((r) => setTimeout(r, 10))
  expect(save).not.toHaveBeenCalled()

  // The run failed: the saved model, with what was released alongside, is back, and saving resumes.
  store.reconStatus = 'error'
  expect(await store.recoverReleasedModel()).toBe(true)
  expect(store.mainSparseCloud.cameras.size).toBe(2)
  expect(store.mainSparseCloud.points.length).toBe(2)
  expect(store.summary).toEqual({ cameras: 2, points: 2 })
  expect(store.reconStatus).toBe('error')
  expect(await store.recoverReleasedModel()).toBe(false)
  store.setCloudVisible('s1', false)
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  for (const spy of [...spies, save]) spy.mockRestore()
})

describe('the idle workers a run ends', () => {
  // Two photos and the model of them.
  const uuids = ['a', 'b']
  const photos = () =>
    uuids.map((uuid) => ({
      id: uuid,
      uuid,
      name: `${uuid}.jpg`,
      kpStatus: 'done',
      kpCount: 1,
      detector: 'other',
      meta: { width: 1000, height: 1000 },
    }))
  const camera = (i) => ({
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [i, 0, 0],
    K: { fx: 1000, fy: 1000, cx: 500, cy: 500 },
  })
  const points = () => SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: uuids.map((uuid) => [uuid, 0]) }])

  it('go once the sparse model is in the project and saved, not before', async () => {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'sparse'
    const store = useReconstructionStore()
    const images = useImagesStore()
    images.images = photos()
    let saved = 0
    const at = []
    const spies = [
      vi.spyOn(images, 'readKeypoints').mockResolvedValue([{ x: 500, y: 500 }]),
      vi.spyOn(workers, 'reconstruct').mockImplementation(async () => {
        const cameras = uuids.map((uuid, i) => ({ uuid, ...camera(i) }))
        return packReconstructionResult({ status: 'done', cameras, points: points(), summary: { nCameras: 2 } }).result
      }),
      vi.spyOn(opfs, 'saveReconstruction').mockImplementation(async (_id, doc) => {
        await new Promise((resolve) => setTimeout(resolve, 5))
        saved = doc.clouds.find((c) => c.kind === 'sparse')?.cameras.length ?? 0
        return { ok: true, files: {} }
      }),
      vi.spyOn(workers, 'endIdleWorkers').mockImplementation(() => {
        at.push({ model: store.mainSparseCloud?.cameras.size, saved })
        return 0
      }),
    ]
    await store.reconstruct({ guidedTrackExtension: false })
    expect(store.reconStatus).toBe('done')
    expect(at).toEqual([{ model: 2, saved: 2 }])
    for (const spy of spies) spy.mockRestore()
  })

  it('are not solved without the descriptors the guided extension needs', async () => {
    setActivePinia(createPinia())
    useProjectsStore().persistenceAvailable = false
    const store = useReconstructionStore()
    const images = useImagesStore()
    images.images = photos()
    const spies = [
      vi.spyOn(images, 'restoreDescriptors').mockResolvedValue({ made: 0, failed: ['a.jpg'], cancelled: false }),
      vi.spyOn(workers, 'reconstruct'),
    ]
    await store.reconstruct({ guidedTrackExtension: true })
    expect(spies[0]).toHaveBeenCalledOnce()
    expect(spies[1]).not.toHaveBeenCalled()
    expect(store.reconStatus).toBe('error')
    for (const spy of spies) spy.mockRestore()
  })

  it('are not detected again to the end after a Cancel, which is no failure', async () => {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'cancel'
    const store = useReconstructionStore()
    const images = useImagesStore()
    images.images = photos().map((im) => ({
      ...im,
      detector: 'sift',
      detectScale: 1,
      detectSettings: { maxDim: 1000 },
      url: `blob:${im.uuid}`,
    }))
    const { entries } = useLog()
    const before = entries.value.length
    workers.resetRun()
    const spies = [
      vi.spyOn(opfs, 'listDescriptorFiles').mockResolvedValue(new Set()),
      vi.spyOn(workers, 'reconstruct'),
      // The user presses Cancel while the photos are detected: their jobs end.
      vi.spyOn(workers, 'detectKeypoints').mockImplementation(async () => {
        workers.stopRun('reconstruction cancelled')
        throw workers.abortError('reconstruction cancelled')
      }),
    ]
    await store.reconstruct({ guidedTrackExtension: true })
    expect(store.reconStatus).toBe('idle')
    expect(spies[1]).not.toHaveBeenCalled()
    expect(entries.value.slice(before).filter((e) => e.level === 'error')).toEqual([])
    workers.resetRun()
    for (const spy of spies) spy.mockRestore()
  })

  it('go before the depth maps prepare the GPU, whose device lives in its worker', async () => {
    setActivePinia(createPinia())
    useProjectsStore().persistenceAvailable = false
    const store = useReconstructionStore()
    const images = useImagesStore()
    images.images = photos()
    store.clouds = [
      {
        id: 's1',
        kind: 'sparse',
        name: 'Sparse cloud',
        createdAt: 1,
        cameras: new Map(uuids.map((uuid, i) => [uuid, camera(i)])),
        points: points(),
      },
    ]
    store.mainSparseId = 's1'
    const order = []
    const spies = [
      vi.spyOn(images, 'whenComputeReady').mockResolvedValue(),
      vi.spyOn(workers, 'endIdleWorkers').mockImplementation(() => order.push('idle workers ended')),
      // The run stops here: nothing after the backend matters to the order.
      vi.spyOn(workers, 'depthBackend').mockImplementation(async () => {
        order.push('GPU prepared')
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      }),
    ]
    await store.computeDepthMaps({ useGpu: true })
    expect(order).toEqual(['idle workers ended', 'GPU prepared'])
    expect(store.reconStatus).toBe('idle')
    for (const spy of spies) spy.mockRestore()
  })

  // A size set by hand, of two photos: `room` is the budget between what the maps take in
  // tiles (0, but for the crops of the sources, which follow the poses) and in one piece (1).
  it.each([
    ['in tiles that fit the budget says so', 0.5, true],
    ['in one piece says nothing', 1.1, false],
    ['that does not fit in tiles either says nothing', -0.1, false],
  ])('a depth-map size set by hand %s', async (_, room, said) => {
    setActivePinia(createPinia())
    useProjectsStore().persistenceAvailable = false
    const store = useReconstructionStore()
    const images = useImagesStore()
    const maxDim = 8000
    const size = { width: maxDim, height: 6000 }
    images.images = photos().map((im) => ({ ...im, meta: { ...im.meta, ...size } }))
    store.clouds = [
      {
        id: 's1',
        kind: 'sparse',
        name: 'Sparse cloud',
        createdAt: 1,
        cameras: new Map(uuids.map((uuid, i) => [uuid, camera(i)])),
        points: points(),
      },
    ]
    store.mainSparseId = 's1'
    const plan = (budget) =>
      planDepthRun({
        maxDim,
        budget,
        backend: 'gpu',
        sizes: uuids.map(() => size),
        reach: () => ({ stretch: [0, 0], reach: [0, 0], margin: 0 }),
        streamMaps: false,
      }).proj.total
    const whole = plan(Infinity),
      tiled = plan(1)
    expect(tiled).toBeLessThan(whole)
    const budget = tiled + room * (whole - tiled)
    const run = vi.fn(async () => {
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    })
    const spies = [
      vi.spyOn(images, 'whenComputeReady').mockResolvedValue(),
      vi.spyOn(workers, 'depthBackend').mockResolvedValue({ gpu: true, maxTextureDim: 16384 }),
      vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue({ ms: 1000, done: true, failed: null, units: 1e9 }),
      vi.spyOn(workers, 'computeDepthMaps').mockImplementation(run),
    ]
    toasts.value = []
    await store.computeDepthMaps({
      maxDim,
      method: 'fast',
      maxSources: 6,
      useGpu: true,
      memBudgetBytes: budget,
      ramBudgetBytes: budget,
    })
    expect(run).toHaveBeenCalled()
    expect(toasts.value.filter((t) => t.kind === 'info').map((t) => t.detail.params.change.key)).toEqual(
      said ? ['memory.change.depthTiles'] : [],
    )
    for (const spy of spies) spy.mockRestore()
  })
})

it('holds saves while switching projects, until the old project is cleared', async () => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.projects = [
    { id: 'old', name: 'Old' },
    { id: 'new', name: 'New' },
  ]
  projects.currentProjectId = 'old'
  const lease = await import('../utils/projectLease.js')
  const spies = [
    vi.spyOn(lease, 'acquireProjectLease').mockResolvedValue(() => {}),
    vi.spyOn(opfs, 'readProject').mockResolvedValue({
      formatVersion: (await import('../core/projectFormat.js')).PROJECT_FORMAT_VERSION,
      images: [],
    }),
    vi.spyOn(opfs, 'readIndex').mockResolvedValue({ projects: [] }),
    vi.spyOn(opfs, 'writeIndex').mockResolvedValue(),
  ]
  const store = useReconstructionStore()
  const save = vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} })
  store.importCloud({ count: 1, pos: new Float64Array([1, 2, 3]) }, 'old.las')
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  save.mockClear()
  // The new id is committed; the old project's cloud is still in memory.
  await projects.switchProject('new')
  expect(projects.currentProjectId).toBe('new')
  expect(projects.isPersisting).toBe(false)
  store.setCloudVisible(store.clouds[0].id, false)
  await new Promise((r) => setTimeout(r, 10))
  // Nothing of the old project reached the new project's folder.
  expect(save).not.toHaveBeenCalled()
  store.clear()
  projects.endSwitch()
  expect(projects.isPersisting).toBe(true)
  for (const spy of [...spies, save]) spy.mockRestore()
})

it('keeps the photos’ IIIF address with the project, for its next Allmaps export', async () => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'iiif'
  const store = useReconstructionStore()
  let saved = null
  const spies = [
    vi.spyOn(opfs, 'saveReconstruction').mockImplementation(async (_id, doc) => {
      saved = doc
      return { ok: true, files: {} }
    }),
    vi.spyOn(opfs, 'loadProducts').mockResolvedValue([]),
    vi.spyOn(opfs, 'loadDepthIndex').mockResolvedValue(null),
  ]
  store.setIiifImages({ template: ' https://iiif.example.org/iiif/3/{stem} ', version: 3 })
  await vi.waitFor(() =>
    expect(saved?.iiifImages).toEqual({ template: 'https://iiif.example.org/iiif/3/{stem}', version: 3 }),
  )

  // Reopened, the project has it back; an older project without one has none.
  setActivePinia(createPinia())
  useProjectsStore().currentProjectId = 'iiif'
  const reopened = useReconstructionStore()
  const load = vi.spyOn(opfs, 'loadReconstruction').mockResolvedValue(saved)
  await reopened.restore({ projectId: 'iiif' })
  expect(reopened.iiifImages).toEqual({ template: 'https://iiif.example.org/iiif/3/{stem}', version: 3 })
  load.mockResolvedValue({ ...saved, iiifImages: undefined })
  await reopened.restore({ projectId: 'iiif' })
  expect(reopened.iiifImages).toBeNull()
  for (const spy of [...spies, load]) spy.mockRestore()
})

it('names a new product in the language the app shows when it is made', async () => {
  const { setLanguage } = await import('../composables/useI18n.js')
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  const store = useReconstructionStore()
  await setLanguage('de')
  try {
    // The name a build dialog's Output step says a new product gets, as the insert gives it.
    expect(store.outputPlan('dense').newName).toBe('Dichte Punktwolke')
    expect(store.outputPlan('ortho').newName).toBe('Orthofoto')
  } finally {
    await setLanguage('en')
  }
  expect(store.outputPlan('dense').newName).toBe('Dense cloud')
  expect(store.outputPlan('mesh').newName).toBe('Mesh')
})

// A step waits until the octree build beside it has stopped. What the user clicks
// meanwhile (another cloud selected, another main model) is for the next step.
describe('a step that waits for an octree build to stop', () => {
  const classes = (n) => ({ classification: new Uint8Array(n).fill(2) })
  const eye = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const model = (id, fx) => ({
    id,
    name: id,
    kind: 'sparse',
    createdAt: 1,
    cameras: new Map([['a', { R: eye, t: [0, 0, 0], K: { fx, fy: fx, cx: 500, cy: 500 } }]]),
    points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: [['a', 0]] }]),
  })
  const flat = (id, extra = {}) => ({
    id,
    name: id,
    kind: 'dense',
    createdAt: 1,
    count: 1,
    pos: new Float32Array(3),
    ...extra,
  })
  const nrm = new Float32Array(3)
  const lod = { dataFile: 'x.lod', hierarchyFile: 'x.hier', points: 1 }
  const settled = (worker) => worker.mock.calls[0][0]

  it.each([
    [
      'a DEM of the ground points',
      (s) => s.generateDem({ points: 'ground', crs: 'local', memBudgetBytes: 1 }),
      'extractLod',
      (input) => expect(input.lod).toMatchObject({ of: 'one' }),
    ],
    ['a mesh', (s) => s.generateMesh({}), 'meshPrepare', (input) => expect(input.dense.pos[0]).toBe(1)],
    [
      'a texture',
      (s) => s.textureMesh({ sourceId: 'mesh' }),
      'textureBegin',
      (input) => expect(input.views[0].K.fx).toBe(1000),
    ],
    [
      'an orthophoto',
      (s) => s.generateOrtho({ surface: 'mesh', crs: 'local' }),
      'generateOrtho',
      (input) => expect(input.images[0].K.fx).toBe(1000),
    ],
  ])('%s works on what was there when it started', async (_, start, op, check) => {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'steps'
    const images = useImagesStore()
    images.images = [{ id: 'a', uuid: 'a', name: 'a.jpg', meta: { width: 1000, height: 1000 } }]
    const store = useReconstructionStore()
    let stopped = null
    const spies = [
      vi.spyOn(images, 'whenComputeReady').mockResolvedValue(),
      vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} }),
      vi.spyOn(opfs, 'lodDir').mockResolvedValue({ removeEntry: async () => {} }),
      vi.spyOn(opfs, 'loadLodFile').mockResolvedValue({}),
      vi.spyOn(opfs, 'pruneLodFiles').mockResolvedValue(0),
      // The build has stopped once its files are gone.
      vi.spyOn(opfs, 'removeLodBuildFiles').mockImplementation(() => new Promise((resolve) => (stopped = resolve))),
      vi
        .spyOn(workers, 'buildLod')
        .mockImplementation(({ name }, { signal }) =>
          name.startsWith('built-')
            ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
            : Promise.resolve({ ...lod, of: name.split('-')[0] }),
        ),
    ]
    const worker = vi.spyOn(workers, op).mockRejectedValue(Object.assign(new Error('enough'), { name: 'AbortError' }))
    store.clouds = [
      model('s1', 1000),
      model('s2', 2000),
      flat('one', { attributes: classes(1), nrm, pos: new Float32Array([1, 0, 0]) }),
      flat('two', { attributes: classes(1), nrm, pos: new Float32Array([2, 0, 0]) }),
      flat('built'),
      { ...flat('mesh'), kind: 'mesh', nVerts: 1, idx: new Uint32Array(3) },
    ]
    store.mainSparseId = 's1'
    store.setMainProduct('built')
    store.depthMaps.set('a', { uuid: 'a', width: 1, height: 1, depth: new Float32Array(1) })
    store.selectCloud('one')
    store.buildCloudLod('built')
    await vi.waitFor(() => expect(workers.buildLod).toHaveBeenCalled())

    const running = start(store)
    await vi.waitFor(() => expect(stopped).not.toBe(null))
    expect(worker).not.toHaveBeenCalled()
    store.selectCloud('two')
    store.mainSparseId = 's2'
    // The build starts over after the step: let it end.
    workers.buildLod.mockImplementation(async ({ name }) => ({ ...lod, of: name.split('-')[0] }))
    stopped(true)
    await vi.waitFor(() => expect(worker).toHaveBeenCalled())
    check(settled(worker))
    await running
    await vi.waitFor(() => expect(store.clouds.find((c) => c.id === 'built').lod).toBeTruthy())
    for (const spy of [...spies, worker]) spy.mockRestore()
  })
})

// A computed cloud lets its arrays go once its octree holds them, whenever that is: a run
// that began with them goes on with them.
describe('a cloud that lets its arrays go during a run', () => {
  const eye = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const points = () => new Float32Array([1, 2, 3])
  const stopped = () => Object.assign(new Error('enough'), { name: 'AbortError' })
  const computed = () => ({
    id: 'one',
    name: 'one',
    kind: 'dense',
    createdAt: 1,
    count: 1,
    pos: points(),
    col: new Uint8Array(3),
    nrm: new Float32Array([0, 0, 1]),
    attributes: { classification: new Uint8Array(1) },
  })
  // A store with that cloud in a saved project, and its octree build under way: it ends
  // when `finish` is called, also where a step has asked it to stop by then.
  async function building() {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'steps'
    const images = useImagesStore()
    images.images = [{ id: 'a', uuid: 'a', name: 'a.jpg', meta: { width: 1000, height: 1000 } }]
    const store = useReconstructionStore()
    let finish, signal
    vi.spyOn(images, 'whenComputeReady').mockResolvedValue()
    vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} })
    vi.spyOn(opfs, 'lodDir').mockResolvedValue({ removeEntry: async () => {} })
    vi.spyOn(opfs, 'pruneLodFiles').mockResolvedValue(0)
    vi.spyOn(workers, 'buildLod').mockImplementation((_, options) => {
      signal = options.signal
      const layout = { normals: true, attributes: [{ name: 'classification', type: 'uint8' }] }
      return new Promise((resolve) => (finish = () => resolve({ points: 1, layout, dataFile: 'one.lod' })))
    })
    store.clouds = [
      {
        id: 's',
        name: 's',
        kind: 'sparse',
        createdAt: 1,
        cameras: new Map([['a', { R: eye, t: [0, 0, 0], K: { fx: 1000, fy: 1000, cx: 500, cy: 500 } }]]),
        points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: [['a', 0]] }]),
      },
      computed(),
    ]
    store.mainSparseId = 's'
    store.selectCloud('one')
    const built = store.buildCloudLod('one')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const cloud = () => store.clouds.find((c) => c.id === 'one')
    const release = async () => {
      finish()
      await built
      expect(cloud().pos).toBeNull()
    }
    return { store, cloud, release, stopping: () => vi.waitFor(() => expect(signal.aborted).toBe(true)) }
  }
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['a DEM', 'generateDem', (s) => s.generateDem({ crs: 'local' }), (input) => Array.from(input.points.pos)],
    ['a mesh', 'meshPrepare', (s) => s.generateMesh({}), (input) => Array.from(input.dense.pos)],
  ])('%s waits for the build to stop, and is made from them', async (_, op, start, got) => {
    const { store, release, stopping } = await building()
    const worker = vi.spyOn(workers, op).mockRejectedValue(stopped())
    const running = start(store)
    await stopping()
    expect(worker).not.toHaveBeenCalled()
    await release()
    await running
    expect(got(worker.mock.calls[0][0])).toEqual([1, 2, 3])
  })

  it('an edit that was at work keeps the points for what it makes', async () => {
    const { store, release } = await building()
    let answer
    const worker = vi.spyOn(workers, 'editCloud').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const running = store.editClouds({ mode: 'classify-ground', sourceIds: ['one'], settings: {} })
    await vi.waitFor(() => expect(worker).toHaveBeenCalled())
    await release()
    answer({ cloud: { count: 1, attributes: { classification: new Uint8Array([2]) } } })
    const made = await running
    expect(Array.from(made.pos)).toEqual([1, 2, 3])
    expect(Array.from(made.nrm)).toEqual([0, 0, 1])
  })

  it('an export that was at work writes them', async () => {
    const { cloud, release } = await building()
    const worker = vi.spyOn(workers, 'exportCloudFile').mockResolvedValue({ blob: new Blob() })
    let frame
    const exportSimilarity = () => new Promise((resolve) => (frame = resolve))
    const running = cloudFileBlob(
      cloud(),
      { format: 'ply', applyGeoref: true, includeColor: true },
      { exportSimilarity, log: () => {} },
    )
    await vi.waitFor(() => expect(frame).toBeTypeOf('function'))
    await release()
    frame({ sim: null, unit: 'model', crs: null, source: null })
    await running
    expect(Array.from(worker.mock.calls[0][0].cloud.pos)).toEqual([1, 2, 3])
  })
})

// A DEM of a kept cloud: its store, with the octree in memory and every point ground.
describe('a DEM of a cloud kept in its octree', () => {
  const n = 200_000
  const pos = Float32Array.from({ length: 3 * n }, (_, i) =>
    i % 3 === 0 ? (Math.floor(i / 3) % 500) / 10 : i % 3 === 1 ? Math.floor(i / 1500) / 10 : 1,
  )
  let store, worker
  beforeEach(async () => {
    const attributes = { classification: new Uint8Array(n).fill(2) }
    const octree = await memoryOctree({ count: n, pos, attributes }, { leafMax: 20_000 })
    const lod = { ...octree.lod, dataFile: 'k.lod', hierarchyFile: 'k.hier' }
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'kept'
    store = useReconstructionStore()
    const files = { 'k.lod': octree.files.data, 'k.hier': octree.files.hierarchy }
    vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} })
    vi.spyOn(opfs, 'loadLodFile').mockImplementation(async (_, name) => files[name])
    vi.spyOn(workers, 'readLodRun').mockImplementation(
      async (input) => (await makeLodOps().readLodRun([input], {})).result,
    )
    vi.spyOn(workers, 'extractLod').mockImplementation(
      async (input) => (await makeLodOps().extractLod([input], { emit: () => {} })).result,
    )
    worker = vi
      .spyOn(workers, 'generateDem')
      .mockRejectedValue(Object.assign(new Error('enough'), { name: 'AbortError' }))
    const kept = { id: 'k', name: 'k', kind: 'dense', createdAt: 1, cameras: new Map(), count: n, pos: null, col: null }
    // (a Region is set on the sparse model)
    const points = SparsePoints.fromRecords([{ x: 0, y: 0, z: 1, views: [] }])
    const sparse = { id: 's', name: 's', kind: 'sparse', createdAt: 1, cameras: new Map(), points }
    store.clouds = [sparse, { ...kept, lod, keptInOctree: true }]
    store.mainSparseId = 's'
    store.selectCloud('k')
  })
  afterEach(() => vi.restoreAllMocks())

  // Positions that fit the budget once: the array read is the one gridded. The pieces of the
  // file that it is read in take what is left; where that is nothing, it is read node by node.
  it.each([
    ['', 32 * n, true],
    [', with nothing beside them', 24 * n, false],
  ])('grids every point where its positions fit the budget%s', async (_, memBudgetBytes, pieces) => {
    await store.generateDem({ crs: 'local', extent: 'all', memBudgetBytes })
    expect(worker.mock.calls[0][0].points.count).toBe(n)
    expect(workers.readLodRun.mock.calls[0][0].pieceBytes > 0).toBe(pieces)
  })

  // A cloud too large to be read whole: nothing of it is held, and none is refused.
  it.each([
    ['with a Region', {}, { min: [-1, -1, 0], max: [60, 20, 2] }],
    ['of chosen classes', { points: 'ground' }, null],
  ])('%s, over the budget, is gridded from the octree', async (_, settings, region) => {
    const memory = await import('./memory.js')
    memory.setMemoryRuntime(() => ({ memBudgetBytes: 16 * n, ramBudgetBytes: 16 * n }))
    try {
      if (region) expect(store.setRegion(region)).toBe(true)
      await store.generateDem({ crs: 'local', ...settings })
      expect(workers.extractLod).toHaveBeenCalled()
      expect(workers.readLodRun).not.toHaveBeenCalled()
      expect(worker).toHaveBeenCalled()
    } finally {
      memory.setMemoryRuntime(() => ({}))
    }
  })
})

// An edit of a computed cloud is kept in its octree alone, as that cloud is: what reads it
// reads its points from there.
describe('a cloud made by an edit, kept in its octree', () => {
  const n = 2000
  const pos = Float32Array.from({ length: 3 * n }, (_, i) =>
    i % 3 === 0 ? (Math.floor(i / 3) % 50) / 10 : i % 3 === 1 ? Math.floor(i / 150) / 10 : 1,
  )
  const eye = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  let store
  beforeEach(async () => {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'edits'
    const images = useImagesStore()
    images.images = [{ id: 'a', uuid: 'a', name: 'a.jpg', meta: { width: 1000, height: 1000 } }]
    store = useReconstructionStore()
    const files = {}
    vi.spyOn(images, 'whenComputeReady').mockResolvedValue()
    vi.spyOn(opfs, 'saveReconstruction').mockResolvedValue({ ok: true, files: {} })
    vi.spyOn(opfs, 'lodDir').mockResolvedValue({ removeEntry: async () => {} })
    vi.spyOn(opfs, 'pruneLodFiles').mockResolvedValue(0)
    vi.spyOn(opfs, 'loadLodFile').mockImplementation(async (_, name) => files[name])
    vi.spyOn(workers, 'buildLod').mockImplementation(async ({ cloud, name }) => {
      const octree = await memoryOctree(cloud, { leafMax: 500 })
      Object.assign(files, { [`${name}.lod`]: octree.files.data, [`${name}.hier`]: octree.files.hierarchy })
      return { ...octree.lod, name, dataFile: `${name}.lod`, hierarchyFile: `${name}.hier` }
    })
    vi.spyOn(workers, 'readLodRun').mockImplementation(
      async (input) => (await makeLodOps().readLodRun([input], {})).result,
    )
    const cameras = new Map([['a', { R: eye, t: [0, 0, 0], K: { fx: 1000, fy: 1000, cx: 500, cy: 500 } }]])
    const points = SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: [['a', 0]] }])
    const dense = (id, extra) => ({
      id,
      name: id,
      kind: 'dense',
      createdAt: 1,
      count: n,
      pos: pos.slice(),
      col: new Uint8Array(3 * n).fill(7),
      nrm: Float32Array.from({ length: 3 * n }, (_, i) => (i % 3 === 2 ? 1 : 0)),
      attributes: { classification: new Uint8Array(n).fill(6) },
      ...extra,
    })
    store.clouds = [
      { id: 's', name: 's', kind: 'sparse', createdAt: 1, cameras, points },
      dense('d', { derived: true }),
      dense('o', {}),
    ]
    store.mainSparseId = 's'
    store.selectCloud('d')
    for (const id of ['d', 'o']) await store.buildCloudLod(id)
    for (const cloud of store.clouds.slice(1)) expect([cloud.pos, cloud.keptInOctree]).toEqual([null, true])
  })
  afterEach(() => vi.restoreAllMocks())

  const settings = { methods: ['sor'], sor: { k: 8, stdRatio: 2 } }
  const edit = (mode, sourceIds) => (s) => s.editClouds({ mode, sourceIds, settings })
  const exported = (format) => (s) => cloudFileBlob(s.clouds[1], { format, includeColor: true }, { log: () => {} })
  const read = (cloud) => [cloud.count, cloud.pos.length / 3, cloud.attributes.classification.length]
  it.each([
    ['a DEM', 'generateDem', (s) => s.generateDem({ crs: 'local', extent: 'all' }), (i) => i.points.count, n],
    // Classified, though none of its points is ground.
    [
      'a DEM of its buildings',
      'generateDem',
      (s) => s.generateDem({ crs: 'local', extent: 'all', points: 'classes', classes: [6] }),
      (i) => i.points.count,
      n,
    ],
    ['a mesh', 'meshPrepare', (s) => s.generateMesh({}), (i) => [i.dense.pos.length, i.dense.nrm.length], [6000, 6000]],
    ['a filter', 'editCloud', edit('filter', ['d']), (i) => read(i.clouds[0]), [n, n, n]],
    ['a ground classification', 'editCloud', edit('classify-ground', ['d']), (i) => i.clouds[0].count, n],
    ['a merge', 'editCloud', edit('merge', ['d', 'o']), (i) => i.clouds.map((c) => c.count), [n, n]],
    ['a PLY export', 'exportCloudFile', exported('ply'), (i) => [i.cloud.count, i.cloud.pos.length], [n, 6000]],
  ])('gives %s every point', async (_, op, start, got, want) => {
    const worker = vi.spyOn(workers, op).mockRejectedValue(Object.assign(new Error('enough'), { name: 'AbortError' }))
    await Promise.resolve(start(store)).catch((err) => expect(err.name).toBe('AbortError'))
    expect(worker).toHaveBeenCalled()
    expect(got(worker.mock.calls[0][0])).toEqual(want)
  })

  // The section tool works out its line before the run, and writes its profile after it.
  it('gives a section its line, and its profile every point', async () => {
    const written = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {})
    const tools = useCloudToolRequests()
    const asked = { line: [0, 0, 0, 0], thickness: 0, extend: true }
    const { settings, reason } = await tools.sectionRequest(store.clouds[1], asked)
    expect(reason).toBeUndefined()
    await tools.downloadSectionProfile(store.clouds[1], { ...settings, thickness: 1e6 }, 'csv')
    expect(written.mock.calls[0][1].trim().split('\n')).toHaveLength(n + 1)
  })
})

// A depth run over storage in memory, its maps made by a stand-in for the worker.
describe('saved depth maps whose files are gone', () => {
  const uuids = ['a', 'b', 'c']
  const pose = {
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [0, 0, 0],
    K: { fx: 1, fy: 1, cx: 0, cy: 0 },
  }
  const settings = { method: 'fast', useGpu: false, geomConsistency: false, maxDim: 100 }
  let store, spies, computed, journals, inputs, leaveGpu, failing
  let build = 0 // of the workers: each test has its own, so none reads another's speeds
  // What the stand-in for the depth worker offers and measures: a GPU 100 times the CPU. It
  // says how fast the first map on the CPU was in a pass after the GPU was left.
  const worker = { gpu: true, rates: { webgpu: 1e5, wasm: 1e3 }, whole: true }

  beforeEach(() => {
    vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'depth'
    const images = useImagesStore()
    images.images = uuids.map((uuid) => ({
      id: uuid,
      uuid,
      name: `${uuid}.jpg`,
      url: `blob:${uuid}`,
      meta: { width: 100, height: 100 },
    }))
    store = useReconstructionStore()
    store.clouds = [
      {
        id: 's1',
        kind: 'sparse',
        name: 'Sparse cloud',
        createdAt: 1,
        // Side by side, so that each map has source views and the speed is measured.
        cameras: new Map(uuids.map((uuid, x) => [uuid, { ...structuredClone(pose), t: [-x, 0, 0] }])),
        points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: uuids.map((uuid) => [uuid, 0]) }]),
      },
    ]
    store.mainSparseId = 's1'
    computed = []
    journals = []
    inputs = []
    leaveGpu = null
    failing = new Set() // the photos that no map can be made of
    worker.gpu = true
    worker.maxTextureDim = null
    worker.engine = `saved-maps-${++build}`
    worker.whole = true
    const save = opfs.saveRunJournal
    spies = [
      vi.spyOn(images, 'whenComputeReady').mockResolvedValue(),
      vi.spyOn(workers, 'depthAck').mockResolvedValue(),
      vi.spyOn(workers, 'depthBackend').mockImplementation(async (_, { gpu }) => ({
        gpu: gpu && worker.gpu,
        engine: worker.engine,
        maxTextureDim: worker.maxTextureDim,
      })),
      // The measurement of the GPU's memory ended with room left: no limit is known.
      // Of the same build as the depth worker.
      vi.spyOn(workers, 'gpuDescribe').mockImplementation(async () => ({
        vendor: 'v',
        architecture: 'a',
        engine: worker.engine,
      })),
      vi.spyOn(workers, 'gpuProbeVram').mockResolvedValue({ usableVramBytes: 2 ** 33, atLeast: true }),
      vi.spyOn(workers, 'measureDepthMaps').mockImplementation(async ({ processor }) => ({
        ms: 1000,
        done: true,
        failed: null,
        units: worker.rates[processor],
        whole: worker.whole,
      })),
      vi.spyOn(opfs, 'saveRunJournal').mockImplementation((id, journal) => {
        journals.push(structuredClone(journal))
        return save(id, journal)
      }),
      vi.spyOn(workers, 'computeDepthMaps').mockImplementation(async (input, { onEvent }) => {
        inputs.push(input)
        await leaveGpu?.(onEvent, input)
        const wanted = (input.refs ?? input.images.map((_, i) => i)).map((i) => input.images[i].uuid)
        computed.push(wanted)
        for (const uuid of wanted.filter((u) => !failing.has(u))) {
          const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
          onEvent('map', [
            { uuid, width: 2, height: 1, ...structuredClone(pose), ...planes, gpu: input.settings.useGpu },
          ])
        }
        return { maps: [], summary: { nMaps: wanted.length, gpuFallbacks: 0 }, loopShare: 0 }
      }),
      // As the worker's fill over maps with nothing to fill and no fill to take out.
      vi
        .spyOn(workers, 'fillDepthMaps')
        .mockImplementation(async ({ refs, found }) =>
          found ? { judged: [] } : { found: refs.map((index) => ({ index, fills: [], refused: {}, filled: 0 })) },
        ),
    ]
  })
  afterEach(() => {
    for (const spy of spies) spy.mockRestore()
    vi.unstubAllGlobals()
  })
  const planesOf = async (meta) => {
    const [entry] = await opfs.loadDepthFiles('depth', [meta])
    return Object.fromEntries(
      await Promise.all(['depth', 'cost', 'rgb'].map(async (key) => [key, await entry.files[key].arrayBuffer()])),
    )
  }
  const removeMap = async (uuid) => {
    for (const key of ['depth', 'cost', 'rgb']) await opfs.removeProjectFile('depth', `depthmaps/${uuid}.${key}.bin`)
  }

  it('fail the step that reads them, and the next depth run makes them again', async () => {
    await store.computeDepthMaps(settings)
    expect(store.depthMapCount).toBe(3)
    await removeMap('b')
    await expect(opfs.loadDepthFiles('depth', store.depthMapsMeta)).rejects.toThrow(/1 of 3 depth maps are gone/)
    await store.computeDepthMaps(settings)
    expect(computed).toEqual([uuids, ['b']])
    expect(await opfs.loadDepthFiles('depth', store.depthMapsMeta)).toHaveLength(3)
  })

  it('keeps maps saved without the fill only to fill them, and takes their fill out before others are computed', async () => {
    const calls = []
    spies.push(
      // Every map judged and written; where only some are judged, the call that judges them
      // answers, and a second one writes them.
      vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async ({ maps, refs, apply }, { onEvent }) => {
        const stats = maps.map(() => ({ considered: 1, keptPct: 100 }))
        if (refs && !apply) return { stats, masks: refs.map(() => new Uint8Array(1)), totals: emptyFilterTotals() }
        for (const i of apply?.refs ?? maps.keys()) {
          const depth = await maps[i].files.depth.arrayBuffer()
          onEvent('filtered', [{ uuid: maps[i].uuid, depth, coverage: {} }])
        }
        return { stats, ms: 0 }
      }),
      vi.spyOn(workers, 'fillDepthMaps').mockImplementation(async ({ maps, refs, found, judged, ...input }, hooks) => {
        const fills = () => [{ pixels: new Int32Array(1), depths: new Float32Array([5]) }]
        if (judged) {
          for (const i of refs) {
            const [depth, cost] = await Promise.all(['depth', 'cost'].map((key) => maps[i].files[key].arrayBuffer()))
            hooks.onEvent('filled', [{ uuid: maps[i].uuid, depth, cost, coverage: {} }])
          }
          return { written: refs.length }
        }
        if (found) return { judged: refs.map((index) => ({ index, fills: fills(), dropped: 0 })) }
        calls.push({
          flatFill: input.settings.flatFill,
          maps: maps.map((m) => m.uuid),
          masked: input.images.map((im) => im.uuid),
        })
        return { found: refs.map((index) => ({ index, fills: fills(), refused: {}, filled: 0 })) }
      }),
    )
    // Which planes of which map each write puts in place, staged ones under their own names.
    const written = []
    for (const name of ['saveDepthPlane', 'saveStagedDepthPlane']) {
      const save = opfs[name]
      spies.push(
        vi.spyOn(opfs, name).mockImplementation((id, uuid, buffers, ...tag) => {
          written.push([name, uuid, Object.keys(buffers).join()])
          return save(id, uuid, buffers, ...tag)
        }),
      )
    }
    useImagesStore().images[0].mask = { blob: new Blob(['mask']) }
    const filtered = { ...settings, geomConsistency: true }
    await store.computeDepthMaps({ ...filtered, flatFill: false })
    expect(calls).toEqual([])
    computed.length = 0
    written.length = 0
    // Every map is kept, but none has the fill: it alone runs.
    expect(await store.computeDepthMaps(filtered)).not.toEqual({ unchanged: true })
    // In place, with no second copy, a map's costs (which mark its filled pixels) first.
    expect(written.every(([name]) => name === 'saveDepthPlane')).toBe(true)
    for (const uuid of uuids) expect(written.filter((w) => w[1] === uuid).map((w) => w[2])).toEqual(['cost', 'depth'])
    expect([computed, calls]).toEqual([[], [{ flatFill: undefined, maps: uuids, masked: ['a'] }]])
    expect(await store.computeDepthMaps(filtered)).toEqual({ unchanged: true })
    calls.length = 0
    await removeMap('b')
    await store.computeDepthMaps(filtered)
    expect(computed).toEqual([['b']])
    expect(calls.map((c) => [c.flatFill, c.maps])).toEqual([
      [false, ['a', 'c']],
      [undefined, uuids],
    ])
  })

  // A stand-in for the fill and the filter. `calls`: the finds (with whether the fill is on) and
  // the computes, in order. `stop(phase)`: throw there, as a cancel or a failure would.
  const standInFill = (calls, stop = () => null) => {
    const compute = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation((input, hooks) => {
      calls.push(['compute'])
      return compute(input, hooks)
    })
    spies.push(
      vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async ({ maps, refs, apply }, { onEvent }) => {
        const stats = maps.map(() => ({ considered: 1, keptPct: 100 }))
        if (refs && !apply) return { stats, masks: refs.map(() => new Uint8Array(1)), totals: emptyFilterTotals() }
        for (const i of apply?.refs ?? maps.keys()) {
          const depth = await maps[i].files.depth.arrayBuffer()
          onEvent('filtered', [{ uuid: maps[i].uuid, depth, coverage: {} }])
        }
        return { stats, ms: 0 }
      }),
      vi.spyOn(workers, 'fillDepthMaps').mockImplementation(async ({ maps, refs, found, judged, settings }, hooks) => {
        const fills = () => [{ pixels: new Int32Array(1), depths: new Float32Array([5]) }]
        const fill = settings.flatFill === false ? [] : fills()
        if (judged) {
          const error = stop('write')
          if (error) throw error
          for (const i of refs) {
            const [depth, cost] = await Promise.all(['depth', 'cost'].map((key) => maps[i].files[key].arrayBuffer()))
            hooks.onEvent('filled', [{ uuid: maps[i].uuid, depth, cost, coverage: {} }])
          }
          return { written: refs.length }
        }
        hooks.onProgress?.(refs.length)
        if (found) return { judged: refs.map((index) => ({ index, fills: fills(), dropped: 0 })) }
        calls.push(['find', settings.flatFill !== false, maps.map((m) => m.uuid).join('')])
        const error = stop('find')
        if (error) throw error
        return { found: refs.map((index) => ({ index, fills: fill, refused: {}, filled: 0 })) }
      }),
    )
  }
  const cancel = () => Object.assign(new Error('cancelled'), { name: 'AbortError' })
  const filtered = { ...settings, geomConsistency: true }
  const savedFill = async () => (await opfs.loadDepthIndex('depth')).fill

  it('lists the maps again, marked as in between, when a run that only fills them is cancelled', async () => {
    const calls = []
    let stopping = null
    standInFill(calls, (phase) => (phase === stopping ? cancel() : null))
    await store.computeDepthMaps({ ...filtered, flatFill: false })
    expect(await savedFill()).toBe(false)
    stopping = 'write'
    await store.computeDepthMaps(filtered)
    expect([store.depthMapCount, await savedFill()]).toEqual([3, 'partial'])
    // The switch turned back: what the stopped run wrote is taken out all the same.
    stopping = null
    calls.length = 0
    await store.computeDepthMaps({ ...filtered, flatFill: false })
    expect([calls, await savedFill()]).toEqual([[['find', false, 'abc']], false])
  })

  it.each([
    ['', false],
    [', also where the index was saved without the mark', true],
  ])('takes the kept maps’ fill out after a run stopped in its final fill%s', async (_, unmarked) => {
    const calls = []
    let stopping = false
    standInFill(calls, (phase) => (stopping && phase === 'write' ? cancel() : null))
    await store.computeDepthMaps(filtered)
    await removeMap('b')
    stopping = true
    await store.computeDepthMaps(filtered)
    expect(await savedFill()).toBe('partial')
    stopping = false
    if (unmarked) {
      const { fill: _fill, ...index } = await opfs.loadDepthIndex('depth')
      await opfs.commitDepthIndex('depth', index)
    }
    calls.length = 0
    await removeMap('b')
    await store.computeDepthMaps(filtered)
    // Out of the kept maps before the other is computed, made again with it.
    expect(calls).toEqual([['find', false, 'ac'], ['compute'], ['find', true, 'abc']])
    expect(await savedFill()).toBe(true)
  })

  it('gives the fill the end of the bar of a run, and all of it where it runs alone', async () => {
    standInFill([])
    const compute = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation((input, hooks) => {
      // As the worker: a report as the pass begins and one as it ends.
      for (const k of [0, 1]) hooks.onProgress?.(k, 1, 'a map', 0.85 * k)
      return compute(input, hooks)
    })
    // The bar as the dialog takes it: the fraction, else the count.
    const run = async (asked) => {
      const seen = []
      let steps = []
      await store.computeDepthMaps(asked, (done, total, label, fraction, phase, listed) => {
        if (listed) steps = listed.map((s) => s.id)
        seen.push([phase, fraction ?? done / total])
      })
      const bar = seen.map(([, f]) => f)
      expect(bar.every((f, i) => f >= (bar[i - 1] ?? 0))).toBe(true)
      return { steps, seen, last: bar.at(-1) }
    }
    await store.computeDepthMaps({ ...filtered, flatFill: false })
    const alone = await run(filtered)
    expect([[...new Set(alone.seen.map(([phase]) => phase))], alone.last]).toEqual([['fill'], 1])
    // Also where no map has anything to rewrite.
    expect((await run({ ...filtered, flatFill: false })).last).toBe(1)
    // A run that takes the fill out of the kept maps, computes one and fills them all.
    await removeMap('b')
    const full = await run(filtered)
    expect([full.steps, full.last]).toEqual([['pass1', 'filter', 'fill'], 1])
    // The matching and the filter have the bar before the fill's part of it.
    const top = (step) => Math.max(...full.seen.filter(([phase]) => phase === step).map(([, f]) => f))
    const before = 1 - DENSE_TUNING.depthFillShare
    expect(top('pass1')).toBeCloseTo(DENSE_TUNING.depthLoopShareAtStart * before, 9)
    expect(top('filter')).toBeCloseTo(before, 9)
  })

  it('keeps the maps, without the fill, where the fill fails', async () => {
    standInFill([], (phase) => (phase === 'find' ? new Error('out of memory') : null))
    toasts.value = []
    await store.computeDepthMaps(filtered)
    expect([store.depthMapCount, store.reconStatus, await savedFill()]).toEqual([3, 'done', 'partial'])
    expect(toasts.value.map((t) => t.detail?.key)).toContain('depthMaps.notice.fillLeftOut.message')
  })

  it('carries the mark of points made of filled pixels from the fusion into a LAS file', async () => {
    await store.computeDepthMaps(settings)
    const cloud = () => ({
      count: 2,
      pos: Float32Array.of(0, 0, 5, 1, 0, 5),
      col: new Uint8Array(6),
      nrm: Float32Array.of(0, 0, -1, 0, 0, -1),
      syn: Uint8Array.of(0, 1),
    })
    spies.push(
      vi
        .spyOn(workers, 'densify')
        .mockImplementation(async ({ mode }) =>
          mode === 'plan' ? { plan: { workers: 1 }, refused: null } : { cloud: cloud(), summary: {} },
        ),
    )
    await store.densify({})
    const dense = store.clouds.find((c) => c.kind === 'dense')
    const parts = [...cloudToLasParts(dense)]
    const file = new Uint8Array(await new Blob(parts).arrayBuffer())
    expect([...parseLas(file).attributes.synthetic]).toEqual([0, 1])
  })

  it.each([
    ['in the first pass, are computed again', 'pass1', ['b']],
    ['in a later pass, start the run again', 'filter', uuids],
    ['as another type of project, start the run again', 'pass1', uuids, 'object'],
  ])('of a stopped run continued %s', async (_, phase, expected, sceneType = 'aerial') => {
    const project = { id: 'depth', name: 'test', sceneType: 'aerial' }
    useProjectsStore().projects = [project]
    await store.computeDepthMaps(settings)
    const metas = structuredClone(store.depthMapsMeta)
    const stopped = { ...journals[0], phase, done: phase === 'pass1' ? metas : [], metas }
    await opfs.removeProjectFile('depth', 'depthmaps/index.json')
    await removeMap('b')
    useProjectsStore().projects = [{ ...project, sceneType }]
    await store.computeDepthMaps(settings, () => {}, { resume: stopped })
    expect(computed).toEqual([uuids, expected])
    expect(await opfs.loadDepthFiles('depth', store.depthMapsMeta)).toHaveLength(3)
  })

  it.each([
    // [case, phase, the maps it kept, the number of photos its filter chose from, detail, the maps computed]
    ['kept by the filter before, start the run again', 'pass1', ['a'], undefined, 'high', uuids],
    ['kept by a filter of another number, start the run again', 'pass1', ['a'], 24, 'high', uuids],
    ['kept by the same filter, stay', 'pass1', ['a'], 36, 'high', ['b']],
    ['not filtered yet, stay', 'pass1', [], undefined, 'high', ['b']],
    ['at Medium, stay', 'pass1', ['a'], undefined, 'medium', ['b']],
    ['all filtered by the filter before, start the run again', 'promoteFilter', [], undefined, 'high', uuids],
    ['all filtered by the same filter, stay', 'promoteFilter', [], 36, 'high', null],
  ])('of a stopped run, %s', async (_, phase, kept, filterMapViews, quality, expected) => {
    standInFill([])
    const images = useImagesStore()
    images.images = images.images.map((im) => ({ ...im, meta: { width: 4000, height: 3000 } }))
    const asked = { ...filtered, maxDim: null, quality }
    await store.computeDepthMaps(asked)
    const metas = structuredClone(store.depthMapsMeta)
    const done = phase === 'pass1' ? metas.filter((m) => m.uuid !== 'b') : []
    const stopped = { ...journals[0], phase, kept, done, metas, filterMapViews }
    await opfs.removeProjectFile('depth', 'depthmaps/index.json')
    journals.length = 0
    await store.computeDepthMaps(asked, null, { resume: stopped })
    expect(computed.slice(1)).toEqual(expected ? [expected] : [])
    // The next continue knows the filter of this run.
    expect(journals.at(-1).filterMapViews).toBe(quality === 'high' ? 36 : undefined)
    expect(store.depthMapCount).toBe(3)
  })

  // Before the start: what is told, and whether the run waits for an answer.
  const notices = () => toasts.value.filter((t) => /^(depthMaps|leftGpu)\./.test(t.detail?.key))
  const full = { ...settings, method: 'auto', useGpu: true }
  const lastLine = () =>
    useLog()
      .entries.value.map((e) => e.message)
      .findLast((m) => m.includes('maps computed on the GPU'))
  it.each([
    // [case, settings, the notice (its key), the method, the GPU asked of the worker]
    ['on a GPU: nothing to tell', full, null, 'full', true],
    ['with no GPU: Fast on the CPU', { ...full, useGpu: false }, 'depthMaps.notice.cpu.message', 'fast', false],
    [
      'with Full chosen and no GPU',
      { ...full, method: 'full', useGpu: false },
      'depthMaps.notice.cpu.message',
      'full',
      false,
    ],
  ])('a depth run %s', async (_, asked, key, method, useGpu) => {
    toasts.value = []
    await store.computeDepthMaps(asked)
    expect(notices().map((t) => t.detail.key)).toEqual(key ? [key] : [])
    if (key) expect(notices()[0].detail.params.method).toBe(method)
    expect(inputs.at(-1).settings).toMatchObject({ useGpu, planarPrior: method === 'full' })
    expect(journals[0].method).toBe(method)
  })

  // Maps that take their time, `seconds(map)` each, on a clock of the test's.
  const clocked = (seconds) => {
    let now = 0
    spies.push(vi.spyOn(performance, 'now').mockImplementation(() => now))
    const make = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation((input, hooks) =>
      make(input, {
        ...hooks,
        onEvent: (ev, args) => {
          if (ev === 'map') now += 1000 * seconds(args[0])
          hooks.onEvent(ev, args)
        },
      }),
    )
  }
  // The times left that the log was told from here on.
  const timesLeft = () => {
    const before = useLog().entries.value.length
    return () =>
      useLog()
        .entries.value.slice(before)
        .map((e) => /about (.+) of matching left/.exec(e.message)?.[1])
        .filter(Boolean)
  }

  it('tells no time before a run whose GPU was timed on a crop alone, and says how to choose Fast', async () => {
    toasts.value = []
    worker.whole = false
    await store.computeDepthMaps(full)
    expect(notices().map((t) => t.detail.key)).toEqual(['depthMaps.notice.unknown.message'])
  })

  // A model of these photos, side by side.
  const photos = (ids) => {
    useImagesStore().images = ids.map((uuid) => ({
      id: uuid,
      uuid,
      name: `${uuid}.jpg`,
      url: `blob:${uuid}`,
      meta: { width: 100, height: 100 },
    }))
    store.clouds = [
      {
        ...store.clouds[0],
        cameras: new Map(ids.map((uuid, x) => [uuid, { ...structuredClone(pose), t: [-x, 0, 0] }])),
        points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: ids.map((uuid) => [uuid, 0]) }]),
      },
    ]
  }
  const sixteen = [...'abcdefghijklmnop']

  it('tells the time left by the maps of each pass, once four of them are timed', async () => {
    photos(sixteen)
    clocked(() => 10)
    const told = timesLeft()
    await store.computeDepthMaps(full)
    // After 5 and 11 maps of the first pass, with the second still to come; 5 of the second.
    expect(told()).toEqual(['3 min', '2 min', '2 min'])
  })

  it('tells none in a run too short to time four maps', async () => {
    clocked(() => 10)
    const told = timesLeft()
    await store.computeDepthMaps(full)
    expect(told()).toEqual([])
  })

  // The browser's preferences, which hold the machine profile → what is kept there.
  const preferences = () => {
    const kept = new Map()
    spies.push(
      vi.spyOn(prefs, 'prefGet').mockImplementation((key) => kept.get(key) ?? null),
      vi.spyOn(prefs, 'prefSet').mockImplementation((key, text) => void kept.set(key, text)),
      // The adapter that the GPU's memory is kept under, so that both keep one profile.
      vi.spyOn(adapters, 'requestGpuAdapter').mockResolvedValue({ info: { vendor: 'v', architecture: 'a' } }),
    )
    return {
      profile: () => JSON.parse([...kept.values()][0]),
      put: (profile) => kept.set([...kept.keys()][0], JSON.stringify(profile)),
    }
  }

  // The run's own speed is kept from 16 maps timed: those after the first one.
  it('takes both passes in a later run as they went on this computer', async () => {
    const kept = preferences()
    photos([...sixteen, 'q'])
    clocked(() => (inputs.at(-1).geomFrom ? 1.8 : 9))
    const told = timesLeft()
    await store.computeDepthMaps(full)
    // Each map's 10,000 pixels against its ten sources, in 9 s.
    const speed = () => kept.profile().rates['depth-full'].gpu
    expect(speed()).toBeCloseTo(100_000 / 9)
    await store.computeDepthMaps({ ...full, keepMaps: false })
    // The geometric pass still to come: 0.3 of the first at first, then 0.2.
    expect(told()).toEqual(['3 min', '2 min', '20 s', '2 min', '1 min', '20 s'])
    // Not from fewer, as in a run that adds a few photos.
    photos(sixteen)
    clocked(() => 20)
    await store.computeDepthMaps({ ...full, keepMaps: false })
    expect(speed()).toBeCloseTo(100_000 / 9)
  })

  it('takes no speed from maps at Low, after which Automatic times a photo at Medium', async () => {
    const kept = preferences()
    photos([...sixteen, 'q'])
    for (const im of useImagesStore().images) im.meta = { width: 4000, height: 3000 }
    clocked(() => 10)
    worker.rates = { webgpu: 1e7, wasm: 1e3 }
    const { maxDim: _set, ...unset } = full
    const speed = () => kept.profile().rates['depth-full']
    await store.computeDepthMaps({ ...unset, quality: 'low' })
    // The timing before the run, of a map of 500 × 375 pixels.
    expect(speed()).toMatchObject({ gpu: worker.rates.webgpu, size: { gpu: 500 * 375 } })
    const timed = workers.measureDepthMaps.mock.calls.length
    await store.computeDepthMaps({ ...unset, quality: 'auto' })
    const again = workers.measureDepthMaps.mock.calls.slice(timed).map(([asked]) => asked)
    expect(again.filter((m) => m.processor === 'webgpu').map((m) => m.settings.maxDim)).toEqual([1000])
    // Then the speed of the maps that it made.
    expect(speed()).toMatchObject({ gpu: (2000 * 1500 * 10) / 10, size: { gpu: 2000 * 1500 } })
  })

  it('leaves a night asleep out of the time left, and of what the next run is told', async () => {
    preferences()
    photos(sixteen)
    let second = 0 // maps of the second pass
    clocked(() => (inputs.at(-1).geomFrom ? (++second === 8 ? 28_800 : 2) : 10))
    const told = timesLeft()
    toasts.value = []
    await store.computeDepthMaps(full)
    await store.computeDepthMaps({ ...full, keepMaps: false })
    // As without it; one line more in the second pass, as much time has passed since the last.
    expect(told()).toEqual(['3 min', '2 min', '20 s', '15 s', '2 min', '1 min', '20 s'])
    expect(notices()).toEqual([])
  })

  it('keeps and uses a share of the geometric pass only where it can be one', async () => {
    const kept = preferences()
    photos(sixteen)
    clocked(() => (inputs.at(-1).geomFrom ? 20 : 10)) // twice the first: no share of it
    await store.computeDepthMaps(full)
    expect(kept.profile().geomShare).toBeUndefined()
    kept.put({ ...kept.profile(), geomShare: { gpu: 29 } })
    const told = timesLeft()
    await store.computeDepthMaps({ ...full, keepMaps: false })
    // By 0.3 of the first pass, as with nothing kept.
    expect(told()[0]).toBe('3 min')
  })

  // A report as each map begins, of the pass of this call from 0, and the filter's from where
  // the maps' part ends, as the workers make them.
  const reporting = () => {
    const make = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation(async (input, hooks) => {
      const n = input.refs?.length ?? input.images.length
      for (let k = 0; k <= n; k++) hooks.onProgress?.(k, n, 'a map', (0.85 * k) / n)
      return { ...(await make(input, hooks)), loopShare: 0.85 }
    })
    spies.push(
      vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async (input, hooks) => {
        hooks.onProgress(0, 1, 'filtering', input.from)
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      }),
    )
  }

  it('never moves the bar back in a continued run, whose saved maps count by the loop share', async () => {
    photos(sixteen)
    const asked = { ...full, method: 'full', geomConsistency: true, _journalMs: 0 }
    const make = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation(async (input, hooks) => {
      if (!input.geomFrom) return { ...(await make(input, hooks)), loopShare: 0.85 }
      // The second pass stops after 14 of its maps.
      await make({ ...input, refs: [...Array(14).keys()] }, hooks)
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    })
    await store.computeDepthMaps(asked)
    const stopped = journals.at(-1)
    expect([stopped.phase, stopped.done.length]).toEqual(['pass2', 14])
    workers.computeDepthMaps.mockImplementation(make)
    reporting()
    const bar = []
    await store.computeDepthMaps(asked, (d, t, lbl, f) => f > 0 && bar.push(f), { resume: stopped })
    expect(bar.length).toBeGreaterThan(2)
    expect(bar).toEqual([...bar].sort((a, b) => a - b))
  })

  it('tells the time of the processor by the maps of a run that saves none', async () => {
    useProjectsStore().persistenceAvailable = false
    let now = 0
    spies.push(vi.spyOn(performance, 'now').mockImplementation(() => now))
    workers.computeDepthMaps.mockImplementation(async (input, { onEvent }) => {
      onEvent('leftGpu', ['device-lost'])
      for (let k = 0; k < 6; k++) {
        now += 100_000
        onEvent('cpuMap', [1])
      }
      return { maps: [], summary: { nMaps: 3, gpuFallbacks: 1 }, loopShare: 0 }
    })
    toasts.value = []
    await store.computeDepthMaps(full)
    expect(notices().map((t) => t.detail.params.known)).toEqual(['no', 'yes'])
  })

  it('gives the run a fresh worker after a GPU call of the measurement that did not end', async () => {
    let held = false, // the worker's turn at the GPU, by the call left behind
      fresh = false // a worker in its place
    spies.push(
      vi.spyOn(workers, 'endIdleWorkers').mockImplementation(({ keep = [] } = {}) => {
        if (held && !keep.includes(0)) fresh = true
        return 1
      }),
    )
    workers.measureDepthMaps.mockImplementation(async ({ processor }) => {
      if (processor !== 'webgpu') return { ms: 1000, done: true, failed: null, units: 1, whole: false }
      held = true
      return { ms: 10_000, done: false, failed: null, units: 100, samples: [{ width: 1, height: 1, ms: 1 }] }
    })
    const make = workers.computeDepthMaps.getMockImplementation()
    // A map behind that call never starts.
    workers.computeDepthMaps.mockImplementation((input, hooks) => (fresh ? make(input, hooks) : new Promise(() => {})))
    await store.computeDepthMaps(full)
    expect(store.depthMapCount).toBe(3)
  })

  it('gives the first call of a measurement the time that the flag says', async () => {
    setTuningOverride('compute', ['measureFirstCallS'], 5)
    await store.computeDepthMaps(full)
    _resetFlagsForTests()
    expect(workers.measureDepthMaps.mock.calls[0][0].firstLimitMs).toBe(5000)
  })

  it('tells nothing twice in a run that a worker crash continues', async () => {
    photos(sixteen)
    worker.whole = false
    clocked(() => 600)
    const make = workers.computeDepthMaps.getMockImplementation()
    let crashed = false
    workers.computeDepthMaps.mockImplementation(async (input, hooks) => {
      if (crashed) return make(input, hooks)
      crashed = true
      await make({ ...input, refs: [...Array(7).keys()] }, hooks)
      throw Object.assign(new Error('unreachable'), { workerCrashed: true })
    })
    toasts.value = []
    await store.computeDepthMaps(full)
    expect(store.depthMapCount).toBe(16)
    expect(notices().map((t) => t.detail.key)).toEqual([
      'depthMaps.notice.unknown.message',
      'depthMaps.notice.long.message',
    ])
  })

  it('names each pass of a Full run to the progress bar, which never goes back', async () => {
    const make = workers.computeDepthMaps.getMockImplementation()
    workers.computeDepthMaps.mockImplementation(async (input, hooks) => {
      // As the worker: a report as each map begins, of its own pass from 0.
      const n = input.refs?.length ?? input.images.length
      for (let k = 0; k <= n; k++) hooks.onProgress(k, n, 'a map', (0.85 * k) / n)
      return { ...(await make(input, hooks)), loopShare: 0.85 }
    })
    spies.push(
      vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async (_, hooks) => {
        hooks.onProgress(3, 3, 'filtering', 1)
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      }),
    )
    const seen = []
    await store.computeDepthMaps({ ...full, method: 'full', geomConsistency: true }, (d, t, lbl, f, phase) => {
      if (phase) seen.push([phase, f])
    })
    expect([...new Set(seen.map(([phase]) => phase))]).toEqual(['pass1', 'pass2', 'filter'])
    const bar = seen.map(([, f]) => f)
    expect(bar).toEqual([...bar].sort((a, b) => a - b))
  })

  it.each([
    ['high', true],
    ['medium', false],
  ])('at %s, checks each place of a map by photos that see it: %s', async (quality, viewsByPlace) => {
    const images = useImagesStore()
    images.images = images.images.map((im) => ({ ...im, meta: { width: 4000, height: 3000 } }))
    const asked = []
    spies.push(
      vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async (input) => {
        asked.push(input.settings.viewsByPlace)
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      }),
    )
    await store.computeDepthMaps({ ...full, maxDim: 0, quality, geomConsistency: true })
    expect(asked).toEqual([viewsByPlace])
  })

  it('does not start when the user declines what it tells, and asks nothing where there is nothing', async () => {
    const confirmStart = vi.fn(async () => false)
    expect(await store.computeDepthMaps({ ...full, useGpu: false }, null, { confirmStart })).toEqual({ declined: true })
    expect([inputs.length, journals.length, store.reconStatus]).toEqual([0, 0, 'idle'])
    await store.computeDepthMaps(full, null, { confirmStart })
    expect(confirmStart).toHaveBeenCalledTimes(1)
    expect(store.depthMapCount).toBe(3)
  })

  it('goes on with the same method when it leaves the GPU, saying why and how long', async () => {
    photos(sixteen)
    let now = 0
    spies.push(vi.spyOn(performance, 'now').mockImplementation(() => (now += 1000)))
    toasts.value = []
    leaveGpu = (onEvent) => {
      leaveGpu = null
      onEvent('leftGpu', ['device-lost'])
    }
    await store.computeDepthMaps(full)
    // The second pass of the Full method starts on the CPU.
    const [first, ...rest] = inputs.map((i) => [i.settings.useGpu, i.settings.planarPrior])
    expect(first).toEqual([true, true])
    expect(rest).toEqual(rest.map(() => [false, true]))
    // Said at once without a time, as the CPU was not measured (the GPU was certain to win),
    // then with the time from four maps there, of the second pass: that notice takes
    // the place of the first, so both are read as they were shown.
    expect(notices().map((t) => t.detail.params.known)).toEqual(['no', 'yes'])
    // The report and the last line name what made the maps of both passes.
    expect(store.depthSummary).toMatchObject({ backend: 'gpu+wasm', nMaps: 16 })
    expect(lastLine()).toContain('16 maps computed on the GPU, 16 on the CPU')
  })

  it('stops with the maps of the second pass that were being written in its journal', async () => {
    // Cameras side by side, so that each map reads the two others.
    for (const [x, uuid] of uuids.entries()) store.clouds[0].cameras.get(uuid).t = [-x, 0, 0]
    const save = opfs.saveStagedDepthPlane
    let write, reach
    const written = new Promise((resolve) => (write = resolve))
    const reached = new Promise((resolve) => (reach = resolve))
    spies.push(
      vi.spyOn(opfs, 'saveStagedDepthPlane').mockImplementation(async (...args) => {
        await written
        return save(...args)
      }),
    )
    leaveGpu = (onEvent, input) => {
      if (!input.geomFrom) return
      const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
      onEvent('map', [{ uuid: 'a', width: 2, height: 1, ...structuredClone(pose), ...planes }])
      reach()
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    }
    const running = store.computeDepthMaps(full)
    await reached
    // The write ends only once the run is stopping.
    await vi.waitFor(() => expect(store.reconStatus).toBe('idle'))
    write()
    await running
    expect(journals.at(-1)).toMatchObject({ phase: 'pass2', done: [{ uuid: 'a' }] })
    // Of the first pass, only what no map reads any more is gone by then: the cost of `a`, and
    // not its depth, which the maps still to be made read.
    const there = async (name) => !!(await opfs.getProjectFile('depth', `depthmaps/${name}.bin`))
    expect([await there('a.g.cost'), await there('a.g.depth'), await there('b.cost')]).toEqual([false, true, true])
    // The run continued ends with the second pass's planes in their place, none beside them.
    leaveGpu = null
    await store.computeDepthMaps(full, null, { resume: journals.at(-1) })
    expect([await there('a.g.depth'), await there('a.depth'), store.depthMapCount]).toEqual([false, true, 3])
  })

  it('opened again, lose what a run without a journal left: staged planes and orthophoto files', async () => {
    await store.computeDepthMaps(settings)
    await opfs.saveStagedDepthPlane('depth', 'a', await planesOf(store.depthMapsMeta[0]))
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('websfm')
    const tmp = await root.getDirectoryHandle('tmp', { create: true })
    await tmp.getDirectoryHandle('ortho-closed-tab', { create: true })
    // Any edit of the model saves it, so that it is on disk as after the run that made it.
    store.setRegion({ min: [-9, -9, -9], max: [9, 9, 9] })
    await vi.waitFor(async () => expect(await opfs.loadReconstruction('depth')).toBeTruthy())
    forgetRuns() // as in a new tab
    await store.restore({ projectId: 'depth' })
    await vi.waitFor(async () => {
      expect(await opfs.getProjectFile('depth', 'depthmaps/a.g.depth.bin')).toBeNull()
      await expect(tmp.getDirectoryHandle('ortho-closed-tab')).rejects.toThrow()
    })
    expect(await opfs.loadDepthFiles('depth', store.depthMapsMeta)).toHaveLength(3)
  })

  it('continues once after a worker crash, from the maps already saved', async () => {
    let crashed = false
    leaveGpu = (onEvent) => {
      if (crashed) return
      crashed = true
      const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
      onEvent('map', [{ uuid: 'a', width: 2, height: 1, ...structuredClone(pose), ...planes }])
      throw Object.assign(new Error('unreachable'), { workerCrashed: true })
    }
    await store.computeDepthMaps(settings)
    expect(inputs.map((i) => i.refs ?? 'all')).toEqual(['all', [1, 2]])
    expect(store.depthMapCount).toBe(3)
    // With the map from before the crash.
    expect(store.depthSummary).toMatchObject({ backend: 'wasm', nMaps: 3 })
    expect(lastLine()).toContain('0 maps computed on the GPU, 3 on the CPU')
  })

  it('asks for the processor again when a run that left the GPU is continued', async () => {
    await store.computeDepthMaps({ ...full, useGpu: false, method: 'full' })
    const stopped = { ...journals[0], phase: 'pass1', done: [], method: 'full' }
    await opfs.removeProjectFile('depth', 'depthmaps/index.json')
    inputs.length = 0
    await store.computeDepthMaps({ ...stopped.settings, method: 'auto', useGpu: true }, null, { resume: stopped })
    expect(inputs[0].settings).toMatchObject({ useGpu: true, planarPrior: true })
  })

  // Within 2 GiB the maps of these photos fit at 3,150 px on the GPU and at 4,050 on the CPU.
  describe('after a second lost device', () => {
    const MiB = 2 ** 20
    const eight = [...'abcdefgh']
    const full = { ...settings, method: 'full', useGpu: true, _journalMs: 0 }
    const lossOf = (vramBytes, returns) => [
      ['gpuLoss', [{ at: Date.now(), vramBytes }]],
      ['leftGpu', ['device-lost', returns]],
    ]
    let gives, lose, made, asked
    const named = { vendor: 'v', architecture: 'a' } // the GPU that comes back
    beforeEach(() => {
      useImagesStore().images = eight.map((uuid) => ({
        id: uuid,
        uuid,
        name: `${uuid}.jpg`,
        url: `blob:${uuid}`,
        meta: { width: 100, height: 100 },
      }))
      store.clouds = [
        {
          ...store.clouds[0],
          cameras: new Map(eight.map((uuid, x) => [uuid, { ...structuredClone(pose), t: [-x, 0, 0] }])),
          points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: eight.map((uuid) => [uuid, 0]) }]),
        },
      ]
      gives = () => false // whether the browser gives a GPU when asked
      lose = () => null // the events of a lost device before a map, of (maps made, on the GPU)
      made = []
      asked = 0
      const stops = new Set()
      spies.push(
        vi.spyOn(workers, 'depthStop').mockImplementation(async (token) => void stops.add(token)),
        // The first worker asked from the page, after a map of another one.
        vi
          .spyOn(workers, 'depthGpuAgain')
          .mockImplementation(async () => ({ gpu: gives(), maxTextureDim: null, adapter: named })),
        vi.spyOn(workers, 'endIdleWorkers'),
      )
      // A worker asked again, as before a pass on the GPU: it answers what the browser gives.
      workers.depthBackend.mockImplementation(async (_, { gpu, again }) => {
        const usable = gpu && (again && made.length ? gives() : worker.gpu)
        return { gpu: usable, engine: worker.engine, maxTextureDim: null, ...(usable && { adapter: named }) }
      })
      // The stand-in: a map at a time, and no further one once it is told to stop, or once it
      // waits for a GPU and the browser gives one, which it asks between its maps.
      workers.computeDepthMaps.mockImplementation(async (input, { onEvent }) => {
        inputs.push(input)
        const refs = input.refs ?? input.images.map((_, i) => i)
        let gpu = input.settings.useGpu
        let waits = !!input.awaitGpu
        let k = 0
        for (; k < refs.length && !stops.has(input.settings.ackToken); k++) {
          if (waits && (asked++, gives())) {
            onEvent('gpuBack', [])
            break
          }
          const lost = lose(made.length, gpu)
          if (lost) {
            for (const [ev, args] of lost) {
              onEvent(ev, args)
              if (ev === 'leftGpu') waits = args[1]
            }
            gpu = false
          }
          const { uuid } = input.images[refs[k]]
          made.push({ uuid, gpu })
          const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
          onEvent('map', [{ uuid, width: 2, height: 1, ...structuredClone(pose), ...planes, gpu }])
          // The other workers of a split pass go on meanwhile.
          await new Promise((resolve) => setImmediate(resolve))
        }
        const rest = k < refs.length && { rest: refs.slice(k) }
        return { maps: [], summary: { nMaps: k, gpuFallbacks: 0 }, loopShare: 0, ...rest }
      })
      toasts.value = []
    })
    const passes = () => inputs.map((i) => [i.settings.useGpu, i.refs, !!i.settings.gpu?.returned, !!i.geomFrom])
    const keys = () => toasts.value.map((t) => t.detail.key).filter((key) => /^(depthMaps|leftGpu)\./.test(key))

    it('has the workers ask for the GPU between maps, ends the pass once one has it and runs the rest there', async () => {
      lose = (n, gpu) => (n === 1 && gpu ? lossOf(150 * MiB, true) : null)
      gives = () => made.length >= 3
      await store.computeDepthMaps(full)
      expect(passes()).toEqual([
        [true, undefined, false, false],
        [true, [3, 4, 5, 6, 7], true, false],
        [true, undefined, true, true],
      ])
      expect(inputs[1].settings.gpu.vramBytes).toBe(150 * MiB)
      expect(asked).toBe(2)
      expect(keys()).toEqual(['leftGpu.depth.message', 'leftGpu.depth.back'])
      expect(lastLine()).toContain('14 maps computed on the GPU, 2 on the CPU')
      expect(journals.some((j) => j.gpuAway && j.vramLimit === 150 * MiB)).toBe(true)
      expect(journals.at(-1).gpuAway).toBeUndefined()
      expect(store.depthMapCount).toBe(8)
    })

    it('times each processor by its own maps where the run leaves the GPU and goes back', async () => {
      photos(sixteen)
      lose = (n, gpu) => (n === 1 && gpu ? lossOf(150 * MiB, true) : null)
      gives = () => made.length >= 9
      let onCpu = 0 // its second map is a slow one
      clocked((map) => (map.gpu ? 10 : ++onCpu === 2 ? 300 : 100))
      const told = timesLeft()
      await store.computeDepthMaps(full)
      // Three times on the CPU, by all its maps, with the second pass on its four workers; once
      // back on the GPU, by those there before and after; the second pass.
      expect(told()).toEqual(['28 min', '24 min', '18 min', '1 min', '2 min'])
    })

    it('corrects the time as the run goes on, and says once that the run takes long', async () => {
      clocked(() => (made.length > 2 ? 600 : 10))
      const told = timesLeft()
      await store.computeDepthMaps(full)
      expect(keys()).toEqual(['depthMaps.notice.long.message'])
      // At the end of the pass by all its maps: 2.4 maps at 7 in 3,610 s.
      expect(told()).toContain('21 min')
    })

    it('tells the time on the processor by four maps there, with the share kept for this computer', async () => {
      preferences()
      photos(sixteen)
      let onGpu = true
      // Quick enough on the GPU that the next run does not time the CPU beside it.
      clocked((map) => (!map.gpu ? 100 : inputs.at(-1).geomFrom ? 1 : 5))
      await store.computeDepthMaps(full) // learns a share of 0.2
      made = []
      toasts.value = []
      lose = (n, gpu) => (n === 1 && gpu && onGpu ? ((onGpu = false), lossOf(150 * MiB, false)) : null)
      await store.computeDepthMaps({ ...full, keepMaps: false })
      const said = toasts.value.filter((t) => t.detail?.key === 'leftGpu.depth.message')
      // 10 maps of the first pass on one worker, and 3.2 of the second on four.
      expect(said.map((t) => render(t.detail.params.time ?? '', 'en'))).toEqual(['unknown', 'about 18 min'])
    })

    it('stays on the CPU after one more loss, and asks no more', async () => {
      lose = (n, gpu) => (gpu && (n === 1 || n === 4) ? lossOf(n === 1 ? 150 * MiB : null, n === 1) : null)
      gives = () => made.length >= 3
      await store.computeDepthMaps(full)
      expect(inputs.slice(2).map((i) => i.settings.useGpu)).not.toContain(true)
      expect(asked).toBe(2)
      // The last one again, with the time from four maps on the processor.
      const last = 'leftGpu.depth.message'
      expect(keys()).toEqual([last, 'leftGpu.depth.back', last, last])
      expect(lastLine()).toContain('2 maps computed on the GPU, 14 on the CPU')
    })

    it('goes on asking when it is continued, stops every worker of a split pass and goes back', async () => {
      await store.computeDepthMaps(full)
      const stopped = { ...journals[0], done: [], metas: [], gpuAway: true, vramLimit: 150 * MiB }
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      inputs.length = 0
      made = []
      toasts.value = []
      worker.gpu = false // the browser gives none as the run starts
      gives = () => made.length >= 2
      workers.depthBackend.mockClear()
      await store.computeDepthMaps(full, null, { resume: stopped })
      const split = Math.min(2, workers.POOL_SIZE)
      expect(inputs.slice(0, split).map((i) => i.settings.useGpu)).toEqual(Array(split).fill(false))
      expect(workers.depthStop.mock.calls.map(([, w]) => w).sort()).toEqual([...Array(split).keys()])
      // Only the first worker asks, and the others are ended before it plans for the GPU.
      expect(inputs.slice(0, split).map((i) => !!i.awaitGpu)).toEqual([true, ...Array(split - 1).fill(false)])
      expect(workers.endIdleWorkers).toHaveBeenCalledWith({ keep: [0], busyToo: true })
      // A new worker knows of no loss: the continued run says so as it first asks.
      expect(workers.depthBackend.mock.calls[0][1].again).toBe(true)
      const back = inputs[split]
      expect([back.settings.useGpu, back.settings.gpu.vramBytes, back.settings.maxDim]).toEqual([true, 150 * MiB, 100])
      // Each map once, on one processor or the other.
      const onCpu = made.filter((m) => !m.gpu).map((m) => m.uuid)
      expect([...onCpu, ...back.refs.map((i) => eight[i])].sort()).toEqual(eight)
      // Begun without a GPU, the run names the one that made its maps.
      expect(lastLine()).toContain('adapter v a, 1 workers')
      expect(lastLine()).toContain('(reason gpu-back)')
      expect(keys()).toEqual(['leftGpu.depth.message', 'leftGpu.depth.back'])
    })

    it('transfers the sparse input as before, and packs it again for the part on the GPU', async () => {
      const given = [] // of each call: the positions it got, and the buffers it took
      const make = workers.computeDepthMaps.getMockImplementation()
      workers.computeDepthMaps.mockImplementation((input, hooks) => {
        given.push([input.sparse.pos.length, hooks.transfer.length])
        for (const buffer of hooks.transfer) structuredClone(buffer, { transfer: [buffer] }) // as postMessage
        return make(input, hooks)
      })
      lose = (n, gpu) => (n === 1 && gpu ? lossOf(150 * MiB, true) : null)
      gives = () => made.length >= 3
      await store.computeDepthMaps({ ...full, method: 'fast' })
      expect(given).toEqual([
        [3, 3],
        [3, 3],
      ])
    })

    it('stays on the CPU where the pass after the one under way does not fit the GPU', async () => {
      await store.computeDepthMaps(full)
      const metas = structuredClone(store.depthMapsMeta)
      // One map is kept: the second pass has the seven others, what is left of the first fewer.
      const stopped = { ...journals[0], done: metas.slice(0, 1), kept: ['a'], metas: [], gpuAway: true }
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      const real = preflight.depthPreflight
      spies.push(
        vi.spyOn(preflight, 'depthPreflight').mockImplementation((plan) => ({
          ...real(plan),
          ...(plan.onGpu && plan.nMaps === 7 && { over: true, need: Infinity }),
        })),
      )
      inputs.length = 0
      made = []
      toasts.value = []
      worker.gpu = false
      gives = () => made.length >= 5
      await store.computeDepthMaps(full, null, { resume: stopped })
      expect(inputs.map((i) => i.settings.useGpu)).not.toContain(true)
      expect(keys()).toEqual(['leftGpu.depth.message'])
      expect(store.depthMapCount).toBe(8)
    })

    it('does not say it is back where the device is lost again before the pass can end', async () => {
      lose = (n, gpu) => (n === 1 && gpu ? lossOf(150 * MiB, true) : null)
      gives = () => made.length >= 3
      let lost = true // at the first look after the pass ended
      const answer = workers.depthBackend.getMockImplementation()
      workers.depthBackend.mockImplementation(async (w, options) => {
        const found = await answer(w, options)
        if (!options.again || !found.gpu || !lost) return found
        lost = false
        return { ...found, gpu: false }
      })
      await store.computeDepthMaps({ ...full, method: 'fast' })
      // The part after the first look is on the CPU, and one more look brings it back.
      expect(passes().map(([gpu, , returned]) => [gpu, returned])).toEqual([
        [true, false],
        [false, false],
        [true, true],
      ])
      expect(keys()).toEqual(['leftGpu.depth.message', 'leftGpu.depth.back'])
    })

    // Two workers, each with a `device.js` of its own, which holds off after a refusal. The
    // first one computes on the GPU: its answer counts, whoever else could get a device.
    it('goes back once the first worker has a device, though it was refused a moment ago', async () => {
      await store.computeDepthMaps(full)
      const stopped = { ...journals[0], done: [], metas: [], gpuAway: true, vramLimit: 150 * MiB }
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      let browser = false // whether it gives an adapter
      const device = { limits: {}, lost: new Promise(() => {}) }
      const adapter = { limits: {}, info: {}, requestDevice: async () => device }
      navigator.gpu = { requestAdapter: async () => (browser ? adapter : null) }
      vi.stubGlobal('name', 'compute no-gpu-adapter') // one request at a time, with no pauses
      const workerDevices = []
      for (let w = 0; w < 2; w++) {
        vi.resetModules()
        workerDevices.push(await import('../workers/gpu/device.js'))
      }
      const has = async (w, again) => !!(await workerDevices[w].ensureDevice({ again }))
      const answer = async (w, again) => ({ gpu: await has(w, again), maxTextureDim: null, engine: 'e' })
      workers.depthGpuAgain.mockImplementation((w) => answer(w, true))
      workers.depthBackend.mockImplementation((w, { gpu, again }) => (gpu ? answer(w, again) : { gpu: false }))
      workers.gpuDescribe.mockImplementation(async ({ worker: w }) =>
        (await has(w)) ? { vendor: 'v', architecture: 'a', engine: 'e' } : null,
      )
      const stops = new Set()
      workers.depthStop.mockImplementation(async (token) => void stops.add(token))
      workers.computeDepthMaps.mockImplementation(async (input, { onEvent, worker: w = 0 }) => {
        inputs.push(input)
        const refs = input.refs ?? input.images.map((_, i) => i)
        const gpu = input.settings.useGpu && (await has(w))
        if (input.settings.useGpu && !gpu) onEvent('leftGpu', ['no-adapter', false])
        let k = 0
        for (; k < refs.length && !stops.has(input.settings.ackToken); k++) {
          // The first worker is in the middle of a map all along: it does not get to ask.
          if (input.awaitGpu && w && (await has(w, true))) {
            onEvent('gpuBack', [{ maxTextureDim: null }])
            break
          }
          const { uuid } = input.images[refs[k]]
          made.push({ uuid, gpu })
          const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
          onEvent('map', [{ uuid, width: 2, height: 1, ...structuredClone(pose), ...planes, gpu }])
          browser = true
          await new Promise((resolve) => setImmediate(resolve))
        }
        const rest = k < refs.length && { rest: refs.slice(k) }
        return { maps: [], summary: { nMaps: k, gpuFallbacks: 0 }, loopShare: 0, ...rest }
      })
      inputs.length = 0
      made = []
      toasts.value = []
      await store.computeDepthMaps(full, null, { resume: stopped })
      expect(keys()).toEqual(['leftGpu.depth.message', 'leftGpu.depth.back'])
      expect(made.filter((m) => m.gpu).length).toBeGreaterThan(8) // the rest, and the second pass
    })
  })

  describe('of a run continued on another processor or in less memory', () => {
    const GiB = 1024 ** 3
    const within = (useGpu, gib, maxDim = null) => ({
      ...settings,
      maxDim,
      quality: 'ultra',
      maxSources: 6,
      method: 'full',
      useGpu,
      memBudgetBytes: gib * GiB,
      ramBudgetBytes: gib * GiB,
    })
    // A run of `was` stopped in `phase` with some of its maps. → its journal and working size.
    const stop = async (was, phase, meta = { width: 8000, height: 6000 }) => {
      const images = useImagesStore()
      images.images = images.images.map((im) => ({ ...im, meta }))
      await store.computeDepthMaps(within(...was))
      const size = inputs[0].settings.maxDim
      const metas = structuredClone(store.depthMapsMeta)
      const done = { pass1: metas.slice(0, 2), pass2: metas.slice(0, 1), promote: [] }[phase]
      const stopped = { ...structuredClone(journals.find((j) => j.phase === phase)), done, metas }
      // The planes of a pass that was under way, staged.
      for (const m of phase === 'pass1' ? [] : metas)
        await opfs.saveStagedDepthPlane('depth', m.uuid, await planesOf(m))
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      forgetRuns() // as in a new tab
      await opfs.saveRunJournal('depth', stopped)
      inputs.length = journals.length = 0
      toasts.value = []
      return { stopped, size }
    }

    it.each([
      // [case, phase, the run that stopped, the run that continues it, where, the maps it computes, what it tells]
      ['of the GPU on the CPU', 'pass1', [true, 2], [false, 2], false, [[2], uuids], 'off'],
      ['of the GPU on the CPU, in the second pass', 'pass2', [true, 2], [false, 2], false, [[1, 2]], 'off'],
      ['too large for the GPU, on the CPU', 'pass2', [false, 2], [true, 2], false, [[1, 2]], 'ram_limit'],
      ['of a size set by hand', 'pass1', [false, 2, 4000], [true, 2, 4000], false, [[2], uuids], 'ram_limit'],
      ['with nothing left to compute, anywhere', 'promote', [true, 2], [false, 0.5], false, [], null],
    ])('go on at their size: %s', async (_, phase, was, now, useGpu, passes, told) => {
      const { stopped, size } = await stop(was, phase)
      await store.computeDepthMaps(within(...now), null, { resume: stopped })
      expect(inputs.map((i) => i.refs ?? uuids)).toEqual(passes)
      for (const i of inputs) expect([i.settings.maxDim, i.settings.useGpu]).toEqual([size, useGpu])
      expect(notices().map((t) => t.detail.params.why)).toEqual(told ? [told] : [])
      expect(store.depthMapCount).toBe(3)
    })

    it.each([
      ['at the size of its quality', [true, 2], [true, 0.5]],
      // A plan for such a size answers with it, whether or not it fits.
      ['at a size set by hand', [true, 2, 3000], [true, 0.5, 3000]],
    ])('stay as they are where they fit nowhere, %s', async (_, was, now) => {
      const { stopped } = await stop(was, 'pass1')
      await store.computeDepthMaps(within(...now), null, { resume: stopped })
      expect([inputs.length, journals.length, store.reconStatus]).toEqual([0, 0, 'error'])
      expect(await opfs.loadRunJournals('depth')).toEqual([stopped])
      expect(await opfs.loadDepthFiles('depth', stopped.metas)).toHaveLength(3)
      const { detail } = toasts.value.find((t) => t.kind === 'error')
      expect(detail.params).toMatchObject({ remedy: { key: 'memory.remedy.depthContinue' }, available: '512 MB' })
    })

    it('go on on the CPU where the GPU would take them at another size', async () => {
      // The largest photo of the project, which this model leaves out, is past the texture side.
      const { stopped } = await stop([false, 64, 9000], 'pass1', { width: 8000, height: 4000 })
      const images = useImagesStore()
      images.images = [
        ...images.images,
        { ...images.images[0], id: 'x', uuid: 'x', meta: { width: 10_000, height: 7500 } },
      ]
      worker.maxTextureDim = 8192
      await store.computeDepthMaps(within(true, 64, 9000), null, { resume: stopped })
      expect(inputs.map((i) => [i.settings.maxDim, i.settings.useGpu])).toEqual(Array(2).fill([9000, false]))
    })

    it('a new run that cannot start leaves the saved maps, and what a stopped run had', async () => {
      const { stopped } = await stop([true, 2], 'pass1')
      const index = { maps: stopped.metas }
      await opfs.commitDepthIndex('depth', index)
      await store.computeDepthMaps(within(true, 0.5, 3000))
      expect([inputs.length, journals.length, store.reconStatus]).toEqual([0, 0, 'error'])
      expect(await opfs.loadDepthIndex('depth')).toEqual(index)
      expect(await opfs.loadDepthFiles('depth', stopped.metas)).toHaveLength(3)
      expect(await opfs.loadRunJournals('depth')).toEqual([stopped])
      expect(store.depthMapsMeta).toHaveLength(3)
      const { detail } = toasts.value.find((t) => t.kind === 'error')
      expect(detail.params.remedy.key).toBe('memory.remedy.depth')
    })

    // The stand-in's maps are 2×1 px: photos of 4×2 at a working size of 2 px.
    it.each([
      ['is that of its maps', { width: 2, height: 1 }, 2],
      ['is none where its maps differ', { width: 4, height: 2 }, null],
    ])('the size of a journal that names none %s', async (_, last, size) => {
      const images = useImagesStore()
      images.images = images.images.map((im) => ({ ...im, meta: { width: 4, height: 2 } }))
      await store.computeDepthMaps(within(false, 2))
      const stopped = structuredClone(journals[0])
      const [a, b] = structuredClone(store.depthMapsMeta)
      Object.assign(stopped, { done: [a, { ...b, ...last }] })
      delete stopped.maxDim
      delete stopped.method
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      forgetRuns() // as in a new tab
      await opfs.saveRunJournal('depth', stopped)
      inputs.length = 0
      await store.computeDepthMaps(within(false, 2), null, { resume: stopped })
      expect(inputs.map((i) => i.settings.maxDim)).toEqual(size ? [size, size] : [])
      if (size) return
      expect(toasts.value.at(-1).detail.key).toBe('depthMaps.cannotContinue.sizes')
      expect(await opfs.loadRunJournals('depth')).toEqual([stopped])
    })
  })

  // With a Region: cameras along x that look at z = 5, 'c' far off, and a box they see or not.
  describe('with a Region', () => {
    const box = (x) => ({ min: [0, -0.5, 4], max: [x, 0.5, 6] })
    beforeEach(() => {
      const at = (x) => ({ ...structuredClone(pose), t: [-x, 0, 0], K: { fx: 100, fy: 100, cx: 50, cy: 50 } })
      const cameras = new Map(uuids.map((uuid, i) => [uuid, at([0, 1, 100][i])]))
      store.clouds = [{ ...store.clouds[0], cameras }]
      store.setRegion(box(1))
    })

    it('makes and keeps the maps of the photos that see it, and records it', async () => {
      // A preview of an earlier run of the photo that does not see it.
      useImagesStore().images[2].hasDepthRecord = true
      await store.computeDepthMaps(settings)
      // Every photo stays a source.
      expect([computed, inputs[0].images.length, journals[0].total]).toEqual([[['a', 'b']], 3, 2])
      expect(inputs[0].settings.region).toMatchObject(box(1))
      expect((await opfs.loadDepthIndex('depth')).region).toEqual(box(1))
      expect(useImagesStore().images[2].hasDepthRecord).toBe(false)
      // All kept is all of those that see it.
      expect(await store.computeDepthMaps(settings)).toEqual({ unchanged: true })
      // Another Region: the maps are made again.
      store.setRegion(box(101))
      await store.computeDepthMaps(settings)
      expect(computed).toEqual([['a', 'b'], uuids])
    })

    it.each([
      ['the same Region goes on with the rest', box(1), [['b']]],
      ['another Region starts again', box(101), [uuids]],
    ])('continues a stopped run: %s', async (_, then, expected) => {
      await store.computeDepthMaps(settings)
      const stopped = { ...journals[0], done: structuredClone(store.depthMapsMeta).slice(0, 1) }
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      computed.length = 0
      store.setRegion(then)
      await store.computeDepthMaps(settings, null, { resume: stopped })
      expect(computed).toEqual(expected)
    })

    it('goes on with its own Region after a worker crash, though it was changed meanwhile', async () => {
      leaveGpu = (onEvent) => {
        leaveGpu = null
        const planes = { depth: new Float32Array([1, 2]), cost: new Float32Array(2), rgb: new Uint8Array(6) }
        onEvent('map', [{ uuid: 'a', width: 2, height: 1, ...structuredClone(pose), ...planes }])
        store.setRegion(box(101))
        throw Object.assign(new Error('unreachable'), { workerCrashed: true })
      }
      await store.computeDepthMaps(settings)
      expect(inputs.map((i) => [i.refs, i.settings.region.max[0]])).toEqual([
        [[0, 1], 1],
        [[1], 1],
      ])
      expect((await opfs.loadDepthIndex('depth')).region).toEqual(box(1))
    })

    // The project opened again: after the run, only the run itself saved something.
    const reopen = async () => {
      const { images } = useImagesStore()
      const { sensors } = useSensorsStore()
      setActivePinia(createPinia())
      Object.assign(useProjectsStore(), { persistenceAvailable: true, currentProjectId: 'depth' })
      useImagesStore().images = images
      useSensorsStore().sensors = sensors
      store = useReconstructionStore()
      await store.restore({ projectId: 'depth' })
    }
    // Far off with 'c', a film scan that a run leaves out as it has no film frame; and 'b',
    // which sees every Region here, gives no map.
    const withoutMaps = () => {
      const images = useImagesStore()
      images.images = [...images.images, { ...images.images[2], id: 'film', uuid: 'film', sensorId: 'film' }]
      useSensorsStore().sensors = [{ id: 'film', kind: 'film', fiducialCalibration: { marks: [{}, {}, {}, {}] } }]
      const [cloud] = store.clouds
      store.clouds = [{ ...cloud, cameras: new Map([...cloud.cameras, ['film', cloud.cameras.get('c')]]) }]
      failing.add('b')
    }
    it.each([
      ['removed', null, 1],
      ['enlarged', box(101), 1],
      ['made smaller', box(0.5), 0],
      ['the same', box(1), 0],
    ])('says to fusion and the orthophoto how many photos it left out once it is %s', async (_, then, missing) => {
      withoutMaps()
      discardAllPersistenceFailures() // of the tests before
      store.setRegion(box(1)) // saves the project
      await flushPersistence()
      await store.computeDepthMaps(settings)
      await reopen()
      expect(store.depthMapCount).toBe(1)
      if (then) store.setRegion(then)
      else store.clearRegion()
      const from = useLog().entries.value.length
      await store.densify({})
      await store.generateOrtho({ surface: 'plane' })
      const said = useLog()
        .entries.value.slice(from)
        .filter((e) => e.message.includes('no depth map, as'))
        .map((e) => [e.source, Number(e.message.match(/(\d+) photo/)[1])])
      expect(said).toEqual(
        missing
          ? [
              ['Dense', missing],
              ['Products', missing],
            ]
          : [],
      )
    })

    it('says that there is no flight outline to take', () => {
      const [cloud] = store.clouds
      store.clouds = [{ ...cloud, cameras: new Map([...cloud.cameras].slice(0, 1)) }]
      const from = useLog().entries.value.length
      expect(store.setRegionFromFlight()).toBe(false)
      expect(
        useLog()
          .entries.value.slice(from)
          .map((e) => e.level),
      ).toEqual(['warn'])
      expect(store.region).toMatchObject(box(1))
    })
  })

  it('measures a photo that has sources, though most have none', async () => {
    // Two photos beside each other see the points from two sides; five see none of them.
    const images = useImagesStore()
    const all = ['a', 'b', ...Array.from({ length: 5 }, (_, i) => `alone${i}`)]
    images.images = all.map((uuid) => ({ ...images.images[0], id: uuid, uuid, name: uuid, url: uuid }))
    const at = (x) => ({ ...structuredClone(pose), t: [x, 0, 0], K: { fx: 100, fy: 100, cx: 50, cy: 50 } })
    const point = (k) => ({
      x: k / 30,
      y: 0,
      z: 5,
      views: [
        ['a', k],
        ['b', k],
      ],
    })
    store.clouds = [
      {
        ...store.clouds[0],
        cameras: new Map(all.map((uuid, i) => [uuid, at(-i)])),
        points: SparsePoints.fromRecords(Array.from({ length: 30 }, (_, k) => point(k))),
      },
    ]
    await store.computeDepthMaps(full)
    const [{ ref, sources }] = workers.measureDepthMaps.mock.calls[0]
    expect([['a', 'b'].includes(ref.uuid), sources.length]).toEqual([true, 1])
  })

  describe('and the memory of the GPU', () => {
    const MiB = 2 ** 20
    const onGpu = { ...settings, useGpu: true, maxDim: 2000 }
    let given // the tile and the limit each run of the worker got
    let builds = 0
    beforeEach(() => {
      given = []
      useImagesStore().images.forEach((im) => (im.meta = { width: 2000, height: 1500 }))
      // Three photos beside each other that see the same points, and a build of the workers
      // that nothing was measured for.
      worker.engine = `gpu memory ${++builds}`
      workers.gpuDescribe.mockResolvedValue({ vendor: 'v', architecture: 'a', engine: worker.engine })
      const at = (x) => ({ ...structuredClone(pose), t: [x, 0, 0], K: { fx: 2000, fy: 2000, cx: 1000, cy: 750 } })
      const seen = (_, k) => ({ x: k / 30, y: 0, z: 5, views: uuids.map((uuid) => [uuid, k]) })
      store.clouds = [
        {
          ...store.clouds[0],
          cameras: new Map(uuids.map((uuid, i) => [uuid, at(-i / 2)])),
          points: SparsePoints.fromRecords(Array.from({ length: 30 }, seen)),
        },
      ]
      const make = workers.computeDepthMaps.getMockImplementation()
      workers.computeDepthMaps.mockImplementation(async (input, hooks) => {
        given.push([input.settings.tilePx, input.settings.gpu.vramBytes / MiB])
        return { ...(await make(input, hooks)), summary: { settings: { tilePx: input.settings.tilePx || null } } }
      })
      worker.maxTextureDim = 16384
      toasts.value = []
    })
    afterEach(_resetFlagsForTests)
    const vram = (mib) => setTuningOverride('compute', ['gpuVramMiB'], mib)
    const told = () => toasts.value.filter((t) => t.kind === 'info').map((t) => t.detail.params.change.key)

    it('says that smaller tiles change the maps, and keeps only maps made in the same tiles', async () => {
      vram(1000)
      await store.computeDepthMaps(onGpu)
      expect([given, told(), store.depthSummary.settings.tilePx]).toEqual([[[0, 1000]], [], null])
      vram(150)
      await store.computeDepthMaps(onGpu)
      expect(given[1]).toEqual([1024, 150])
      expect([told(), store.depthSummary.settings.tilePx]).toEqual([['memory.change.depthTiles'], 1024])
      expect(computed).toEqual([uuids, uuids])
      expect(await store.computeDepthMaps(onGpu)).toEqual({ unchanged: true })
    })

    it('holds the limit of a lost device when the run is continued, and says the tiles it brings', async () => {
      vram(300)
      const make = workers.computeDepthMaps.getMockImplementation()
      workers.computeDepthMaps.mockImplementationOnce(async (input, hooks) => {
        hooks.onEvent('gpuLoss', [{ at: 1, vramBytes: 150 * MiB }])
        hooks.onEvent('depthTiles', [{ tilePx: 1024, needBytes: 200 * MiB, limitBytes: 150 * MiB }])
        return make(input, hooks)
      })
      await store.computeDepthMaps(onGpu)
      expect([told(), store.depthSummary.settings.tilePx]).toEqual([['memory.change.depthTiles'], 1024])
      const stopped = { ...journals.at(-1), phase: 'pass1', done: [], metas: [] }
      expect([stopped.vramLimit, stopped.vramTilePx]).toEqual([150 * MiB, 1024])
      // Whole maps again: none of that run's is kept.
      expect(await store.computeDepthMaps(onGpu)).toBeUndefined()
      await store.computeDepthMaps(onGpu, () => {}, { resume: stopped })
      // Its tile holds by itself: the maps of the run are one set.
      await store.computeDepthMaps(onGpu, () => {}, { resume: { ...stopped, vramLimit: null } })
      expect(given).toEqual([
        [0, 300],
        [0, 300],
        [1024, 150],
        [1024, 300],
      ])
      expect(store.depthSummary.settings.tilePx).toBe(1024)
      expect(told()).toHaveLength(1)
    })

    // The run as the worker gets it, and the keys of what was told.
    const ran = () => {
      const { useGpu, planarPrior, tilePx, maxDim } = inputs.at(-1).settings
      return { useGpu, full: planarPrior, tilePx, maxDim }
    }
    const saidOf = () =>
      toasts.value.map((t) => t.detail?.params?.why ?? t.detail?.params?.change?.key ?? t.detail?.key)

    it.each([
      // [case, method, the GPU memory, what runs, what is told]
      ['Auto takes Fast on the CPU', 'auto', 8, { useGpu: false, full: false, tilePx: 0 }, ['gpu_too_small']],
      ['Full stays Full, on the CPU', 'full', 8, { useGpu: false, full: true, tilePx: 0 }, ['gpu_too_small']],
      ['a tile that fits is enough', 'auto', 200, { useGpu: true, full: true }, ['memory.change.depthTiles']],
    ])('too small also in the smallest tiles, by the plan: %s', async (_, method, mib, run, said) => {
      vram(mib)
      await store.computeDepthMaps({ ...onGpu, method })
      expect(ran()).toMatchObject(run)
      expect(saidOf()).toEqual(said)
      // A GPU that cannot take the maps is not timed.
      const timed = workers.measureDepthMaps.mock.calls.map(([{ processor }]) => processor)
      expect(timed.includes('webgpu')).toBe(run.useGpu)
    })

    it('tells no smaller tiles where the run goes to the CPU for its speed', async () => {
      vram(200)
      worker.rates = { webgpu: 10, wasm: 1000 }
      await store.computeDepthMaps({ ...onGpu, method: 'full' })
      worker.rates = { webgpu: 1e5, wasm: 1e3 }
      expect(ran()).toMatchObject({ useGpu: false, tilePx: 0 })
      expect(saidOf()).toEqual(['cpu_faster'])
    })

    it('measures the GPU again before the processor is chosen, once, where its size would change the run', async () => {
      _resetGpuForTests()
      // Another program held the GPU when it was measured first; the store keeps that size.
      const gpu = { atLeast: false, uploadBps: 1, readbackBps: 1 }
      workers.gpuProbeVram.mockClear()
      workers.gpuProbeVram
        .mockResolvedValueOnce({ ...gpu, usableVramBytes: 8 * MiB })
        .mockResolvedValue({ ...gpu, usableVramBytes: 4000 * MiB })
      await store.computeDepthMaps({ ...onGpu, method: 'auto' })
      expect([ran(), saidOf()]).toEqual([{ useGpu: true, full: true, tilePx: 0, maxDim: 2000 }, []])
      expect(workers.gpuProbeVram).toHaveBeenCalledTimes(2)
      const [probed, timed] = [workers.gpuProbeVram, workers.measureDepthMaps].map((f) => f.mock.invocationCallOrder)
      expect(probed.at(-1)).toBeLessThan(timed[0])
    })

    it.each([
      // [case, the tile and limit of the journal, the GPU memory now, what runs, what is told]
      ['in its tiles', { vramTilePx: 1024 }, 4000, { useGpu: true, tilePx: 1024 }, []],
      [
        'in smaller ones where the GPU has less now, as after a lost device',
        { vramTilePx: 1024 },
        60,
        { useGpu: true, tilePx: 512 },
        ['memory.change.depthTiles'],
      ],
      [
        'in smaller ones within the limit that its lost device left',
        { vramTilePx: 1024, vramLimit: 60 * 2 ** 20 },
        4000,
        { useGpu: true, tilePx: 512 },
        ['memory.change.depthTiles'],
      ],
      ['on the CPU where no tile fits', { vramTilePx: 1024 }, 8, { useGpu: false, tilePx: 1024 }, ['ram_limit']],
    ])('continues a run at its size, %s', async (_, held, mib, run, said) => {
      vram(4000)
      await store.computeDepthMaps({ ...onGpu, maxDim: 1800 })
      const metas = structuredClone(store.depthMapsMeta)
      const stopped = { ...journals.find((j) => j.phase === 'pass1'), done: metas.slice(0, 1), metas: [], ...held }
      await opfs.removeProjectFile('depth', 'depthmaps/index.json')
      toasts.value = []
      vram(mib)
      await store.computeDepthMaps({ ...onGpu, maxDim: 1800 }, null, { resume: stopped })
      expect(inputs.at(-1).refs).toEqual([1, 2])
      expect(ran()).toMatchObject({ ...run, maxDim: 1800 })
      expect(saidOf()).toEqual(said)
    })

    it('says that the run moved to the processor only when the GPU is left, not at a lost device alone', async () => {
      vram(4000)
      leaveGpu = (onEvent) => {
        leaveGpu = null
        onEvent('gpuLoss', [{ at: 1, vramBytes: 2000 * MiB }])
      }
      await store.computeDepthMaps({ ...onGpu, keepMaps: false })
      expect(saidOf()).toEqual([])
      leaveGpu = (onEvent) => {
        leaveGpu = null
        onEvent('gpuLoss', [{ at: 2, vramBytes: null }])
        onEvent('leftGpu', ['device-lost'])
      }
      await store.computeDepthMaps({ ...onGpu, keepMaps: false })
      expect(saidOf()).toEqual(['leftGpu.depth.message'])
    })

    it('takes smaller tiles where the GPU shares a memory that the maps leave too little of', async () => {
      setTuningOverride('memory', ['sharedGpuBytes'], 1)
      vi.spyOn(workers, 'gpuProbeVram').mockResolvedValue({ usableVramBytes: 2048 * MiB, atLeast: true })
      // Upright beside wide: the layers of a call are squares, which the plan of the maps in
      // memory does not count. The budget holds those maps and not a byte more.
      const sizes = [0, 1, 2].map((i) => (i ? { width: 2000, height: 1500 } : { width: 1500, height: 2000 }))
      useImagesStore().images.forEach((im, i) => (im.meta = sizes[i]))
      const plan = {
        maxDim: 2000,
        budget: Infinity,
        backend: 'gpu',
        nSources: onGpu.maxSources,
        geomConsistency: false,
      }
      const { total } = planDepthRun({ ...plan, sizes }).proj
      const room = {
        maxSources: 6,
        memBudgetBytes: total,
        memWorkingBytes: total,
        memCapacityBytes: total + 1024 * MiB + 1,
      }
      await store.computeDepthMaps({ ...onGpu, ...room })
      // A tile of 1,536 px would do for the GPU, but its maps would not fit the budget: the
      // planes that they are put together in come on top.
      expect(given[0][0]).toBe(1024)
      expect(workers.computeDepthMaps.mock.calls[0][0].settings).toMatchObject({ useGpu: true, maxDim: 2000 })
      expect(toasts.value.at(-1).detail.key).toBe('memory.reduced')
      // With a little more, the maps are whole.
      await store.computeDepthMaps({ ...onGpu, ...room, memCapacityBytes: total + 1100 * MiB })
      expect(given[1][0]).toBe(0)
    })
  })
})

it('retries a failed save with the model as it is, also where a file it would reuse is gone', async () => {
  discardAllPersistenceFailures()
  const root = memoryDirectory()
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'retry'
  const store = useReconstructionStore()
  store.importCloud({ count: 1, pos: new Float64Array([1, 2, 3]) }, 'first.las')
  await flushPersistence()
  const project = await (await root.getDirectoryHandle('websfm')).getDirectoryHandle('projects')
  const dir = await (await project.getDirectoryHandle('retry')).getDirectoryHandle('reconstruction')
  const full = vi.spyOn(dir, 'getFileHandle').mockImplementation(async (name, options) => {
    if (options?.create) throw new Error('disk full')
    return dir.children.get(name)
  })
  store.importCloud({ count: 1, pos: new Float64Array([4, 5, 6]) }, 'second.las')
  await expect(flushPersistence()).rejects.toThrow('disk full')
  full.mockRestore()
  for (const name of [...dir.children.keys()]) if (name.endsWith('.bin')) dir.children.delete(name)
  await retryPersistence()

  setActivePinia(createPinia())
  useProjectsStore().currentProjectId = 'retry'
  const reopened = useReconstructionStore()
  await reopened.restore({ projectId: 'retry' })
  expect(reopened.clouds.map((c) => [...c.pos])).toEqual([
    [1, 2, 3],
    [4, 5, 6],
  ])
  vi.unstubAllGlobals()
})

it('says so when a cloud cannot be written, and leaves the saved model as it was', async () => {
  const root = memoryDirectory()
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'broken'
  const store = useReconstructionStore()
  store.importCloud({ count: 1, pos: new Float64Array([1, 2, 3]) }, 'first.las')
  await vi.waitFor(async () => expect((await opfs.loadReconstruction('broken'))?.clouds).toHaveLength(1))
  const [cloud] = store.clouds
  cloud.pos = null
  store.renameCloud(cloud.id, 'renamed')
  // What the "Unsaved changes" card shows.
  await vi.waitFor(() =>
    expect(persistenceFailures.value.map((f) => f.error.message).join()).toContain('neither its points nor an octree'),
  )
  expect((await opfs.loadReconstruction('broken')).clouds[0].name).not.toBe('renamed')
  discardAllPersistenceFailures()
  vi.unstubAllGlobals()
})

// The Region's outline stands along the same up as the local frame of the products.
describe('the up of the model without a georeference', () => {
  const unit = (v) => v.map((x) => x / Math.hypot(...v))
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  // A camera at C that looks `deg` off the vertical, flying along +x.
  const camera = (C, deg) => {
    const z = [0, Math.sin((deg * Math.PI) / 180), -Math.cos((deg * Math.PI) / 180)]
    const x = [1, 0, 0]
    const R = [x, cross(z, x), z].map(unit)
    return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K: { fx: 1, fy: 1, cx: 1, cy: 1 } }
  }
  const strip = (n, deg) => Array.from({ length: n }, (_, i) => camera([i * 9, 0, 10], deg))

  it.each([
    ['mostly oblique photos', [...strip(12, 60), ...strip(4, 2)]],
    ['oblique photos only', strip(12, 60)],
  ])('is that of the products for %s', (_, list) => {
    setActivePinia(createPinia())
    useProjectsStore().persistenceAvailable = false
    const store = useReconstructionStore()
    const points = SparsePoints.fromRecords(
      Array.from({ length: 400 }, (_, i) => ({ x: (i % 20) * 6, y: Math.floor(i / 20) * 3, z: (i % 7) / 20 })),
    )
    const cameras = new Map(list.map((cam, i) => [`c${i}`, cam]))
    store.clouds = [{ id: 's', kind: 'sparse', name: 'Sparse cloud', createdAt: 1, cameras, points }]
    store.mainSparseId = 's'
    const up = buildLocalFrame(list, points).up
    store.modelUp().forEach((v, k) => expect(v).toBeCloseTo(up[k], 6))
    store.surveyUp().forEach((v, k) => expect(v).toBeCloseTo(up[k], 6))
    expect(up[2]).toBeGreaterThan(0.99)
  })

  // Photos taken all round a thing show no vertical: the products' frame takes the thinnest
  // axis of the points, and a step that drops surface by the way it faces takes none.
  it('is not guessed for the mesh where the cameras show none', () => {
    setActivePinia(createPinia())
    useProjectsStore().persistenceAvailable = false
    const store = useReconstructionStore()
    const points = SparsePoints.fromRecords(
      Array.from({ length: 400 }, (_, i) => ({ x: (i % 20) - 10, y: Math.floor(i / 20) - 10, z: (i % 7) / 20 })),
    )
    const around = Array.from({ length: 12 }, (_, i) => {
      const a = (i * Math.PI) / 6
      const C = [20 * Math.cos(a), 20 * Math.sin(a), ((i % 3) - 1) * 8]
      const z = unit([-C[0], -C[1], -C[2]])
      const x = unit(cross(z, [0, 0, 1]))
      const R = [x, cross(z, x), z]
      return [
        `c${i}`,
        { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K: { fx: 1, fy: 1, cx: 1, cy: 1 } },
      ]
    })
    store.clouds = [{ id: 's', kind: 'sparse', name: 'Sparse cloud', createdAt: 1, cameras: new Map(around), points }]
    store.mainSparseId = 's'
    expect(store.modelUp()).not.toBeNull()
    expect(store.surveyUp()).toBeNull()
  })
})
