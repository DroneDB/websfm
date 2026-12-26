import { ref } from 'vue'
import { expect, it, vi } from 'vitest'
import { createCloudExports } from './clouds.js'
import { MAX_FLOAT64_XYZ_POINTS } from '../../core/bufferLimit.js'

const store = vi.hoisted(() => ({ buildCloudLod: null, exportCloudTiles: null, whenLodMayBuild: null }))
const worker = vi.hoisted(() => ({ exportPointTiles: null }))
vi.mock('../../workers/computeClient.js', async (original) => ({
  ...(await original()),
  exportPointTiles: (...args) => worker.exportPointTiles(...args),
}))
vi.mock('../../stores/useReconstructionStore.js', () => ({ useReconstructionStore: () => store }))
vi.mock('../../utils/download.js', () => ({ downloadBlob: vi.fn(), pickSaveTarget: vi.fn() }))

it('waits for the octree of a cloud too large to copy before writing its 3D Tiles', async () => {
  const cloud = { id: 'c', name: 'Dense', kind: 'dense', count: MAX_FLOAT64_XYZ_POINTS + 1 }
  store.buildCloudLod = vi.fn(async () => {
    cloud.lod = { points: cloud.count, bounds: { min: [0, 0, 0], max: [1, 1, 1] } }
  })
  store.exportCloudTiles = vi.fn(async () => ({ blob: new Blob(), points: cloud.count, contentTiles: 1, levels: 1 }))
  const log = vi.fn()
  const exports = createCloudExports({
    clouds: ref([cloud]),
    currentCrs: ref('local'),
    log,
    projectBase: () => 'p',
    selectedCloud: ref(cloud),
  })
  await exports.doExportTiles3d({ tiling: 'lod' })
  expect(store.buildCloudLod).toHaveBeenCalledWith('c')
  expect(store.exportCloudTiles).toHaveBeenCalledOnce()
  expect(log.mock.calls.map(([, level]) => level)).not.toContain('error')
})

it('builds the octree of a cloud without one for its 3D Tiles once the running step has ended', async () => {
  const cloud = { id: 'c', name: 'Dense', kind: 'dense', count: 1, pos: new Float32Array(3), col: null }
  let end
  store.whenLodMayBuild = vi.fn(() => new Promise((resolve) => (end = resolve)))
  worker.exportPointTiles = vi.fn(async () => ({ blob: new Blob(), points: 1, contentTiles: 1, levels: 1 }))
  const log = vi.fn()
  const exports = createCloudExports({
    clouds: ref([cloud]),
    currentCrs: ref('local'),
    log,
    projectBase: () => 'p',
    selectedCloud: ref(cloud),
  })
  const done = exports.doExportTiles3d({ tiling: 'lod' })
  await vi.waitFor(() =>
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/once the running step/), 'info', 'Export'),
  )
  expect(worker.exportPointTiles).not.toHaveBeenCalled()
  end()
  await done
  expect(worker.exportPointTiles).toHaveBeenCalledOnce()
})
