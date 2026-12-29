import { describe, expect, it, vi } from 'vitest'
import { createProductRuns } from './productRuns.js'
import { render } from '../../core/i18n/index.js'
import { toasts } from '../../composables/useToasts.js'
import { generateDem as workerGenerateDem, generateOrtho as workerGenerateOrtho } from '../../workers/computeClient.js'

vi.mock('../../workers/computeClient.js', () => ({
  generateDem: vi.fn(),
  generateOrtho: vi.fn(),
  releaseIdleWorkers: vi.fn(() => true),
  demBlocks: vi.fn(),
  demCogAdd: vi.fn(),
  demFinish: vi.fn(),
  throwIfCancelled: vi.fn(),
  endWorkersAfter: vi.fn(() => () => {}),
  endIdleWorkers: vi.fn(),
  cancelRun: vi.fn(),
  orthoOpenWork: vi.fn(async () => []),
  POOL_SIZE: 1,
  isAbort: (err) => err?.name === 'AbortError',
}))

// orthoSurfacePayload for the plane and mesh surfaces: the fit sample from whatever
// cloud demSource offers, including a streamed one (pos: null, read from its octree).
function setup({ source = null, mesh = null, extract = null, overrides = {} } = {}) {
  const log = vi.fn()
  const runs = createProductRuns({
    activeRegion: () => null,
    dem: { value: null },
    demSource: { value: source },
    depthMapInput: vi.fn(),
    effectiveFrameSpec: vi.fn(),
    frameModelFor: { value: () => ({}) },
    frameStampOf: () => 's',
    groundSource: { value: null },
    images: { value: [] },
    imagesStore: {},
    isPersisting: () => false,
    log,
    mainSparseCloud: { value: null },
    meshCloud: { value: mesh },
    ortho: { value: null },
    orthoSurfaces: {
      value: [
        { id: 'plane', available: true },
        { id: 'mesh', available: !!mesh },
      ],
    },
    projects: { currentProjectId: 'p' },
    reconStatus: { value: 'idle' },
    saveProductRecord: vi.fn(),
    sparseCameras: { value: new Map() },
    withPreviewUrl: (r) => r,
    extractCloudPoints: extract,
    ...overrides,
  })
  return { runs, log }
}
const local = { source: 'local', frameSpec: { kind: 'local' } }
const flatCloud = (n) => ({ count: n, pos: Float64Array.from({ length: 3 * n }, (_, i) => i) })

describe('orthoSurfacePayload fit sample', () => {
  it("reads a streamed cloud's sample from its octree", async () => {
    const cloud = { kind: 'dense', pos: null, lod: { dataFile: 'a', hierarchyFile: 'b' }, count: 5_000_000 }
    const extract = vi.fn(async () => ({ cloud: flatCloud(1000) }))
    const { runs } = setup({ source: { cloud, kind: 'dense', count: cloud.count }, extract })
    const p = await runs.orthoSurfacePayload({ surface: 'plane' }, local)
    expect(extract).toHaveBeenCalledWith(cloud, expect.objectContaining({ fields: 'xyz', maxPoints: 200_000 }))
    expect(p).toMatchObject({ kind: 'plane', count: 1000, framePointCount: 1000 })
    expect([...p.pos.subarray(0, 3)]).toEqual([0, 1, 2])
  })

  it('samples a resident cloud by stride', async () => {
    const cloud = { kind: 'dense', ...flatCloud(10) }
    const { runs } = setup({ source: { cloud, kind: 'dense', count: 10 } })
    const p = await runs.orthoSurfacePayload({ surface: 'plane' }, local)
    expect(p.count).toBe(10)
  })

  it('refuses a plane with no cloud, and places a mesh frame on its own vertices', async () => {
    const mesh = {
      name: 'm',
      count: 1,
      nVerts: 3,
      pos: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0),
      idx: Uint32Array.of(0, 1, 2),
    }
    const { runs, log } = setup({ mesh })
    expect(await runs.orthoSurfacePayload({ surface: 'plane' }, local)).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/needs a point cloud/), 'warn', 'Products')
    const p = await runs.orthoSurfacePayload({ surface: 'mesh' }, local)
    expect(p).toMatchObject({ kind: 'mesh', framePointCount: 3 })
  })

  it('reports a failed octree read instead of throwing', async () => {
    const cloud = { kind: 'dense', pos: null, lod: {}, count: 9 }
    const { runs, log } = setup({
      source: { cloud, kind: 'dense', count: 9 },
      extract: vi.fn(async () => {
        throw new Error('gone')
      }),
    })
    expect(await runs.orthoSurfacePayload({ surface: 'plane' }, local)).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/octree failed: gone/), 'error', 'Products')
  })
})

describe('the raster size before the run', () => {
  // 400 k points over a 1,000 × 500 site plus a thin far fringe the Dense core leaves out.
  function siteCloud() {
    const n = 400_000,
      pos = new Float64Array(n * 3)
    for (let i = 0; i < n; i++) {
      // An odd period: the estimate's sample (every 2nd point) holds the fringe's share.
      const far = i % 201 === 0
      pos[i * 3] = far ? 3000 + (i % 977) : ((i * 7919) % 100_000) / 100
      pos[i * 3 + 1] = far ? -2000 : ((i * 104_729) % 50_000) / 100
      pos[i * 3 + 2] = (i % 13) * 0.1
    }
    return { kind: 'dense', count: n, pos }
  }
  const similarity = {
    source: 'georef',
    unit: 'm',
    frameSpec: {
      kind: 'similarity',
      scale: 1,
      R: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      t: [0, 0, 0],
      crs: 'EPSG:32632',
      unit: 'm',
    },
  }

  // A Region that cut the points is the extent: no Dense core trim of what it leaves.
  const site = { min: [-1, -2001, -1], max: [5000, 501, 2] }
  it.each([
    ['the dense core of every point', null],
    ['every point a Region leaves', site],
  ])('estimates the DEM the worker grids from %s', async (_, region) => {
    const cloud = siteCloud()
    const deps = { ...runsDeps(cloud), activeRegion: () => region, effectiveFrameSpec: async () => similarity }
    const runsFrame = createProductRuns(deps)
    const est = await runsFrame.estimateRasterSize('dem', { crs: 'local', extent: 'core' })
    // The worker: every point, its core extent, demGeometry over the points inside.
    const { coreExtent, demGeometry } = await import('../../core/products/dem.js')
    const { pointView } = await import('../../core/products/pointView.ts')
    const bounds = region ? undefined : coreExtent(cloud.pos, cloud.count)
    const run = demGeometry(pointView(cloud), { bounds })
    expect(est.approx).toBe(true)
    expect(Math.abs(est.width - run.width) / run.width).toBeLessThan(0.02)
    expect(Math.abs(est.height - run.height) / run.height).toBeLessThan(0.02)
    expect(est.gsd).toBeCloseTo(run.gsd, 1)
  })

  it('is exact for an ortho over the DEM, and waits for a georeference it would have to fit', async () => {
    const dem = { width: 3000, height: 2000, gsd: 0.5, originX: 0, originY: 0, unit: 'm' }
    const runs = createProductRuns({
      ...runsDeps(null),
      dem: { value: dem },
      effectiveFrameSpec: async () => similarity,
      validGeoref: { value: null },
      projects: { currentProjectId: 'p', currentCrs: 'EPSG:32632' },
    })
    expect(await runs.estimateRasterSize('ortho', { surface: 'dem', longSide: 6000 })).toMatchObject({
      width: 6000,
      height: 4001,
      approx: false,
    }) // cells = ceil(span / gsd) + 1
    expect(await runs.estimateRasterSize('dem', { crs: 'project' })).toEqual({
      unavailable: { key: 'raster.sizeLater.georef' },
    })
  })
})

function runsDeps(cloud) {
  return {
    activeRegion: () => null,
    dem: { value: null },
    demSource: { value: cloud && { cloud, kind: 'dense', count: cloud.count } },
    depthMapInput: vi.fn(),
    effectiveFrameSpec: vi.fn(),
    frameModelFor: { value: () => ({}) },
    frameStampOf: () => 's',
    groundSource: { value: null },
    images: { value: [] },
    imagesStore: {},
    isPersisting: () => false,
    log: vi.fn(),
    mainSparseCloud: { value: null },
    meshCloud: { value: null },
    ortho: { value: null },
    orthoSurfaces: { value: [] },
    projects: { currentProjectId: 'p' },
    reconStatus: { value: 'idle' },
    saveProductRecord: vi.fn(),
    sparseCameras: { value: new Map() },
    withPreviewUrl: (r) => r,
    extractCloudPoints: null,
  }
}

// The closing line names the raster as built: a tiled DEM's record holds a preview
// overview in width/height/gsd and its full size in fullWidth/fullHeight/fullGsd.
describe('the DEM closing line', () => {
  it('gives the full raster size, not the overview', async () => {
    workerGenerateDem.mockResolvedValueOnce({
      width: 1055,
      height: 2499,
      gsd: 0.0093,
      fullWidth: 2111,
      fullHeight: 4998,
      fullGsd: 0.00465,
      unit: 'model',
    })
    let put = null
    const { runs, log } = setup({
      source: { cloud: { ...flatCloud(30), kind: 'dense' }, kind: 'dense', count: 30, name: 'Dense cloud' },
      overrides: {
        effectiveFrameSpec: vi.fn(async () => local),
        putRasterProduct: (r) => (put = { ...r, name: 'DEM' }),
      },
    })
    await runs.generateDem({})
    // The run's wall time rides on the record, for the Quality Report's Runs.
    expect(put.buildMs).toBeGreaterThanOrEqual(0)
    expect(Number.isInteger(put.buildMs)).toBe(true)
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/^DEM "DEM": 2,111 × 4,998 cells at 0\.00465 model units in [\d.]+ s$/),
      'success',
      'Products',
    )
  })
})

describe('a DEM of a cloud too large to stage, before its octree is built', () => {
  // Past one buffer of Float64 positions; nothing reads `pos` on this path.
  const cloud = { kind: 'dense', count: 100_000_000, pos: new Float64Array(3) }
  const run = async (extract, overrides = {}, settings = {}) => {
    const putRasterProduct = vi.fn((r) => ({ ...r, name: 'DEM' }))
    const { runs, log } = setup({
      source: { cloud, kind: 'dense', count: cloud.count },
      extract,
      overrides: {
        effectiveFrameSpec: vi.fn(async () => local),
        isPersisting: () => true,
        putRasterProduct,
        ...overrides,
      },
    })
    await runs.generateDem(settings)
    return { log, putRasterProduct }
  }

  it('records on the DEM that its cloud was imported, for the report once the cloud is gone', async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const extract = vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: true } }))
    const imported = { cloud: { ...cloud, imported: true }, kind: 'dense', count: cloud.count }
    const { putRasterProduct } = await run(extract, { demSource: { value: imported } })
    expect(putRasterProduct.mock.calls[0][0].fromPhotos).toBe(false)
  })

  it('reads the octree, which waits for the build, instead of failing', async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const extract = vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: true } }))
    const { putRasterProduct } = await run(extract)
    expect(extract).toHaveBeenCalledWith(cloud, expect.objectContaining({ fields: 'xyz' }), expect.any(Function))
    expect(putRasterProduct).toHaveBeenCalled()
  })

  it('takes the ground points of a cloud classified in memory from its octree as well', async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const classified = { ...cloud, attributes: { classification: new Uint8Array(1) } }
    const extract = vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: true } }))
    const overrides = { groundSource: { value: { cloud: classified, kind: 'dense', count: cloud.count } } }
    const { putRasterProduct } = await run(extract, overrides, { points: 'ground' })
    expect(extract).toHaveBeenCalledWith(classified, expect.objectContaining({ classes: [2] }), expect.any(Function))
    expect(putRasterProduct.mock.calls[0][0]).toMatchObject({ points: 'ground' })
  })

  it("sends the project's scene type with the settings, and says what Auto takes", async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const extract = vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: true } }))
    const { log } = await run(extract, { projects: { currentProjectId: 'p', currentSceneType: 'object' } })
    expect(workerGenerateDem.mock.calls.at(-1)[0].settings.sceneType).toBe('object')
    expect(log.mock.calls.filter(([text]) => /^DEM: Auto → the median/.test(text))).toHaveLength(1)
  })

  it('gives every camera for the frame, and marks a disabled one as surveying nothing', async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const camera = {
      R: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      t: [0, 0, 0],
      K: { fx: 1 },
    }
    const extract = vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: true } }))
    await run(extract, {
      images: { value: [{ uuid: 'a', enabled: false }, { uuid: 'b' }] },
      mainSparseCloud: {
        value: {
          cameras: new Map([
            ['a', camera],
            ['b', camera],
          ]),
        },
      },
    })
    const [{ cameras }] = workerGenerateDem.mock.calls.at(-1)
    expect(cameras.map((c) => [c.uuid, c.surveys])).toEqual([
      ['a', false],
      ['b', true],
    ])
  })

  it('keeps the DEM there was when the wait is cancelled', async () => {
    const reconStatus = { value: 'idle' }
    const extract = vi.fn(async () => {
      throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
    })
    const { log, putRasterProduct } = await run(extract, { reconStatus })
    expect(log).toHaveBeenCalledWith('DEM cancelled', 'info', 'Products')
    expect(putRasterProduct).not.toHaveBeenCalled()
    expect(reconStatus.value).toBe('idle')
  })
})

describe('the source of a DEM', () => {
  const GiB = 2 ** 30
  const plain = {
    source: 'local',
    frameSpec: { origin: [0, 0, 0], east: [1, 0, 0], north: [0, 1, 0], up: [0, 0, 1], crs: 'local', unit: 'model' },
  }
  // `pos` is not read to decide. 24 bytes a point staged; one buffer holds 89,391,104 points.
  it.each([
    ['53 M points in 4 GiB, no octree yet', 53e6, 4 * GiB, true, {}, false],
    ['53 M points in 4 GiB, with an octree', 53e6, 4 * GiB, true, { lod: {} }, false],
    ['a copy of exactly the budget', 1e6, 24e6, true, { lod: {} }, false],
    ['a copy one byte over the budget', 1e6, 24e6 - 1, true, {}, true],
    ['the same with its octree built', 1e6, 24e6 - 1, true, { lod: {} }, true],
    ['the most points one buffer holds', 89_391_104, 4 * GiB, true, { lod: {} }, false],
    ['one point more, whatever the budget', 89_391_105, 16 * GiB, true, {}, true],
    ['an unsaved project, which can build no octree', 1e6, 24e6 - 1, false, {}, false],
  ])('%s', async (_, count, memBudgetBytes, saved, extra, octree) => {
    const cloud = { id: 'c', kind: 'dense', count, pos: new Float32Array(3), ...extra }
    const withLodBuildsHeld = vi.fn()
    const { runs } = setup({
      source: { cloud, kind: 'dense', count },
      extract: vi.fn(),
      overrides: { effectiveFrameSpec: async () => local, isPersisting: () => saved, withLodBuildsHeld },
    })
    await runs.generateDem({ memBudgetBytes })
    expect(withLodBuildsHeld.mock.calls[0][1]).toEqual({ reads: octree ? 'c' : null })
  })

  // A grid past 4,096 cells a side is made in blocks: 8 bytes a point more, for the lists
  // of each block's points, and one block.
  it.each([
    ['a grid in one piece', { gsd: 1 }, false],
    ['a grid in blocks', { gsd: 0.01 }, true],
  ])('counts the block lists of %s where they decide', async (_, size, octree) => {
    const n = 5_000_000
    const pos = new Float32Array(3 * n)
    for (let i = 0; i < n; i++) {
      pos[3 * i] = (i * 7919) % 100
      pos[3 * i + 1] = (i * 104729) % 97
    }
    const cloud = { id: 'c', kind: 'dense', count: n, pos }
    const withLodBuildsHeld = vi.fn()
    const overrides = { effectiveFrameSpec: async () => plain, isPersisting: () => true, withLodBuildsHeld }
    const { runs } = setup({ source: { cloud, kind: 'dense', count: n }, extract: vi.fn(), overrides })
    await runs.generateDem({ ...size, extent: 'all', memBudgetBytes: n * 32 })
    expect(withLodBuildsHeld.mock.calls[0][1]).toEqual({ reads: octree ? 'c' : null })
  })

  it('grids a cloud kept in its octree from the arrays read for the run', async () => {
    workerGenerateDem.mockClear()
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const cloud = { id: 'c', kind: 'dense', count: 10, pos: null, keptInOctree: true, lod: {} }
    const extract = vi.fn()
    const holdCloudPoints = vi.fn((list, run) =>
      run(async () => (c) => (list.includes(c) ? { ...c, ...flatCloud(10) } : c)),
    )
    const { runs } = setup({
      source: { cloud, kind: 'dense', count: cloud.count },
      extract,
      overrides: {
        effectiveFrameSpec: async () => local,
        putRasterProduct: (r) => ({ ...r, name: 'DEM' }),
        holdCloudPoints,
      },
    })
    await runs.generateDem({})
    expect(holdCloudPoints.mock.calls[0][0]).toEqual([cloud])
    expect(extract).not.toHaveBeenCalled()
    expect(workerGenerateDem.mock.calls[0][0].points).toEqual({ pos: flatCloud(10).pos, count: 10 })
  })

  it('says that an Auto cell is made from part of the points', async () => {
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const cloud = { id: 'c', kind: 'dense', count: 100_000_000, pos: new Float32Array(3) }
    const { runs, log } = setup({
      source: { cloud, kind: 'dense', count: cloud.count },
      extract: vi.fn(async () => ({ cloud: flatCloud(3), plan: { complete: false, spacing: 2 } })),
      overrides: {
        effectiveFrameSpec: async () => local,
        isPersisting: () => true,
        putRasterProduct: (r) => ({ ...r, name: 'DEM' }),
      },
    })
    await runs.generateDem({ memBudgetBytes: 2 * GiB })
    // 100 M points at 32 bytes with a quarter kept for the grid, against the budget.
    expect(render(toasts.value.at(-1).detail)).toBe(
      'Only part of the points of the cloud are read, so that the step fits in memory: 4.0 GB needed, 2.0 GB available.',
    )
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/Auto cell is larger/), 'warn', 'Products')
  })

  it.each([
    ['has no octree', {}],
    ['has one', { lod: {} }],
  ])('grids every point of a cloud that fits in memory and %s', async (_, extra) => {
    workerGenerateDem.mockClear()
    workerGenerateDem.mockResolvedValueOnce({ width: 2, height: 2, gsd: 1 })
    const cloud = { id: 'c', kind: 'dense', ...flatCloud(10), ...extra }
    // As when the octree's build has failed: a DEM that asks for it fails.
    const extract = vi.fn(async () => {
      throw new Error('the cloud has no octree')
    })
    const putRasterProduct = vi.fn((r) => ({ ...r, name: 'DEM' }))
    const { runs } = setup({
      source: { cloud, kind: 'dense', count: cloud.count },
      extract,
      overrides: { effectiveFrameSpec: vi.fn(async () => local), isPersisting: () => true, putRasterProduct },
    })
    // A cell so wide that an octree would give it a coarse level only.
    await runs.generateDem({ gsd: 1000, memBudgetBytes: 10 * 24 })
    expect(extract).not.toHaveBeenCalled()
    expect(workerGenerateDem.mock.calls[0][0].points).toEqual({ pos: cloud.pos, count: 10 })
    expect(putRasterProduct).toHaveBeenCalled()
  })
})

describe('the maps of an orthophoto', () => {
  it('say which photos are masked', async () => {
    workerGenerateOrtho.mockClear()
    const cloud = { kind: 'dense', ...flatCloud(10) }
    const { runs } = setup({
      source: { cloud, kind: 'dense', count: 10 },
      overrides: {
        effectiveFrameSpec: vi.fn(async () => local),
        images: { value: [{ uuid: 'a', mask: { blob: null } }, { uuid: 'b' }] },
        depthMapInput: vi.fn(async () => ({ streamed: true, maps: [{ uuid: 'a' }, { uuid: 'b' }] })),
      },
    })
    await runs.generateOrtho({ surface: 'plane' })
    const [{ maps }] = workerGenerateOrtho.mock.calls.at(-1)
    expect(maps.map((m) => [m.uuid, m.masked])).toEqual([
      ['a', true],
      ['b', false],
    ])
  })
})
