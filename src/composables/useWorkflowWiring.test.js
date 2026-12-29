// What a workflow block gives its run, over the real stores.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as depthReuse from '../core/dense/depthReuse.js'
import { SparsePoints } from '../core/sfm/sparsePoints.js'
import { createWorkflow } from '../core/workflow.js'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import * as opfs from '../utils/opfs.js'
import * as workers from '../workers/computeClient.js'
import { usePipelineHost } from './usePipelineHost.js'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('a block asks for the GPU although the page found no adapter when it opened', async () => {
  vi.useFakeTimers()
  vi.resetModules() // the settings and the probe are kept per page
  const answers = [null, null, null]
  const requestAdapter = vi.fn(async () => (answers.length ? answers.shift() : { info: { vendor: 'nvidia' } }))
  vi.stubGlobal('navigator', { hardwareConcurrency: 4, userAgent: 'Chrome/140', gpu: { requestAdapter } })
  const pinia = await import('pinia')
  pinia.setActivePinia(pinia.createPinia())
  const { useImagesStore } = await import('../stores/useImagesStore.js')
  const { usePipelineHost } = await import('./usePipelineHost.js')
  const { createWorkflow } = await import('../core/workflow.js')
  const images = useImagesStore()
  images.images = [{ id: 1, uuid: 'u', name: 'a.jpg', meta: {}, kpStatus: null, kpCount: 0 }]
  const detectAll = vi.spyOn(images, 'detectAll').mockResolvedValue()
  const { workflow } = usePipelineHost()
  await vi.advanceTimersByTimeAsync(3_000)
  expect(requestAdapter).toHaveBeenCalledTimes(3)

  const recipe = createWorkflow('Detect', ['detect-features'])
  recipe.defaults.warningPolicy = 'continue'
  void workflow.workflowRunner.start(recipe)
  await vi.waitFor(() => expect(detectAll).toHaveBeenCalled())
  expect(detectAll.mock.calls[0][0].useGpu).toBe(true)
})

describe('a block run again over the output of an earlier run', () => {
  const uuids = ['a', 'b']
  afterEach(() => vi.restoreAllMocks())

  // A project of two photos with their features, a sparse model (`tracks`: with the tie
  // points that depth maps need; `enabled`: whether its photos are) and depth maps that are all
  // still valid.
  async function rerun(type, { tracks = true, enabled = true } = {}) {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.currentProjectId = 'p'
    const images = useImagesStore()
    images.images = uuids.map((uuid) => ({
      id: uuid,
      uuid,
      name: `${uuid}.jpg`,
      meta: { width: 100, height: 100 },
      kpStatus: 'done',
      kpCount: 1,
      enabled,
    }))
    const recon = useReconstructionStore()
    const camera = (x) => ({
      R: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      t: [x, 0, 0],
      K: { fx: 100, fy: 100, cx: 50, cy: 50 },
    })
    recon.clouds = [
      {
        id: 's',
        kind: 'sparse',
        createdAt: 1,
        cameras: new Map(uuids.map((uuid, i) => [uuid, camera(i)])),
        points: SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: tracks ? uuids.map((uuid) => [uuid, 0]) : [] }]),
      },
    ]
    recon.mainSparseId = 's'
    const maps = uuids.map((uuid) => ({ uuid, width: 1, height: 1 }))
    recon.depthMapsMeta = maps
    // As a run saves it: with the clipped surfaces of its maps filled.
    vi.spyOn(opfs, 'loadDepthIndex').mockResolvedValue({ maps, fill: true })
    vi.spyOn(opfs, 'depthFilesPresent').mockResolvedValue(() => true)
    vi.spyOn(depthReuse, 'reusableDepthMaps').mockImplementation(({ cameraKeys }) =>
      maps.filter((m) => cameraKeys[m.uuid]),
    )
    vi.spyOn(images, 'whenComputeReady').mockResolvedValue()
    vi.spyOn(workers, 'depthBackend').mockResolvedValue({ gpu: false })
    const compute = [
      vi.spyOn(images, 'detectAll').mockResolvedValue(),
      vi.spyOn(workers, 'computeDepthMaps').mockResolvedValue(),
    ]
    const { workflow } = usePipelineHost()
    const recipe = createWorkflow('Again', [type])
    recipe.defaults = { ...recipe.defaults, warningPolicy: 'continue', reusePolicy: 'rerun' }
    const ok = await workflow.workflowRunner.start(recipe)
    return {
      ok,
      ...Object.values(workflow.workflowStatuses.value)[0],
      computed: compute.some((c) => c.mock.calls.length),
    }
  }

  it.each(['detect-features', 'compute-depth'])('completes when all of it is kept: %s', async (type) => {
    expect(await rerun(type)).toMatchObject({ ok: true, status: 'completed', computed: false })
  })

  it.each([
    ['the model has no tie points for it', { tracks: false }],
    ['every photo of the model is disabled', { enabled: false }],
  ])('fails when nothing can be made, and leaves it as it was: %s', async (_, project) => {
    expect(await rerun('compute-depth', project)).toMatchObject({
      ok: false,
      status: 'failed',
      detail: 'Depth Maps did not replace its output',
      computed: false,
    })
  })
})
