// The runs of a project with the limits of a computer, over the real stores: what they
// refuse, what they offer and where they start.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from '../core/i18n/index.js'
import { useGcpsStore } from '../stores/useGcpsStore.js'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useModalsStore } from '../stores/useModalsStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import { lodWait } from '../stores/reconstruction/cloudLod.js'
import { createWorkflow, createWorkflowBlock } from '../core/workflow.js'
import { DEPTHMAP_DEFAULTS, MESH_DEFAULTS, MESH_PRESETS } from '../core/defaults.user.js'
import { confirmDialog } from './useConfirmations.js'
import { useComputeSettings } from './useComputeSettings.js'
import { useDialogSettings } from './useDialogSettings.js'
import { usePipelineHost } from './usePipelineHost.js'
import { runLocked } from './useRunLock.js'

vi.mock('./useConfirmations.js', async (original) => ({ ...(await original()), confirmDialog: vi.fn() }))

const LIMITS = { memBudgetGb: 2, maxPhotos: 77, maxGigapixels: 0.087, detail: 'medium', meshQuality: 'low' }

// A project with `n` photos of 20 MP; `limits` null for one without.
function open(n, { limits = LIMITS, dispatch } = {}) {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = false
  projects.projects = [{ id: 'p', name: 'P', ...(limits ? { dataset: { org: 'o', ds: 'd', limits } } : {}) }]
  projects.currentProjectId = 'p'
  useImagesStore().images = Array.from({ length: n }, (_, i) => ({
    id: i,
    uuid: `u${i}`,
    name: `${i}.jpg`,
    meta: { width: 5472, height: 3648 },
    kpStatus: 'done',
    kpCount: 10,
  }))
  const recon = useReconstructionStore()
  const runs = {
    depth: vi.spyOn(recon, 'computeDepthMaps').mockResolvedValue(),
    sparse: vi.spyOn(recon, 'reconstruct').mockResolvedValue(),
    mesh: vi.spyOn(recon, 'generateMesh').mockResolvedValue(),
    dem: vi.spyOn(recon, 'generateDem').mockResolvedValue(),
  }
  return { projects, runs, ...usePipelineHost({ dispatch }) }
}

beforeEach(() => {
  confirmDialog.mockReset().mockResolvedValue(false)
})

describe('a step that does not fit', () => {
  it('is not started, and a lower detail is offered that runs it', async () => {
    const { pipeline, runs } = open(60)
    confirmDialog.mockResolvedValueOnce(true)
    const result = await pipeline.runComputeDepthMaps({ quality: 'high', maxDim: 3000 })
    expect(result).toMatchObject({ ok: false, cancelled: false })
    expect(result.reason).toContain('Medium detail fits')
    expect(confirmDialog.mock.calls[0][0].confirmLabel).toContain('Medium')
    await vi.waitFor(() => expect(runs.depth).toHaveBeenCalledOnce())
    expect(runs.depth.mock.calls[0][0]).toEqual({ quality: 'medium', maxDim: null })
  })

  it('opens Depth Maps on the lower detail when the maps are too fine for a later step', async () => {
    const { pipeline } = open(60)
    useReconstructionStore().depthSummary = { settings: { quality: 'high' } }
    confirmDialog.mockResolvedValueOnce(true)
    expect(await pipeline.runGenerateDem({})).toMatchObject({ ok: false })
    const modals = useModalsStore()
    await vi.waitFor(() => expect(modals.depthMapsOpen).toBe(true))
    expect(modals.depthMapsPrefill).toEqual({ quality: 'medium', maxDim: null })
  })

  it('is only told in its result when a workflow runs it', async () => {
    const { pipeline, workflow, runs } = open(80)
    workflow.workflowRunner.running.value = true
    const result = await pipeline.runReconstruct({})
    expect(result.reason).toContain('80 photos')
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(runs.sparse).not.toHaveBeenCalled()
    expect(pipeline.progressOpen.value).toBe(false)
  })

  it('offers the terrain mesh for a full mesh no quality holds, and makes it on a yes only', async () => {
    const { pipeline, runs } = open(10, { limits: null })
    runs.mesh.mockResolvedValueOnce({ refused: true })
    await pipeline.runGenerateMesh({ method: 'full' })
    await vi.waitFor(() => expect(confirmDialog).toHaveBeenCalledOnce())
    expect(runs.mesh).toHaveBeenCalledOnce()

    runs.mesh.mockResolvedValueOnce({ refused: true })
    confirmDialog.mockResolvedValueOnce(true)
    await pipeline.runGenerateMesh({ method: 'full', replaceMain: true })
    // There is no DEM yet, so it is built first; the full mesh stays.
    await vi.waitFor(() => expect(runs.mesh).toHaveBeenCalledTimes(3))
    expect(runs.dem).toHaveBeenCalledOnce()
    expect(runs.mesh.mock.calls[2][0]).toMatchObject({ method: 'terrain', replaceMain: false })
  })

  it('makes no terrain mesh by itself when a workflow runs', async () => {
    const { pipeline, workflow, runs } = open(10, { limits: null })
    workflow.workflowRunner.running.value = true
    runs.mesh.mockResolvedValue({ refused: true })
    await pipeline.runGenerateMesh({ method: 'full' })
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(runs.mesh).toHaveBeenCalledOnce()
    expect(runs.dem).not.toHaveBeenCalled()
  })

  it('runs as before in a project without limits', async () => {
    const { pipeline, runs } = open(80, { limits: null })
    await pipeline.runComputeDepthMaps({ quality: 'ultra' })
    expect(runs.depth).toHaveBeenCalledOnce()
  })
})

it('says that the run waits for the point cloud index', async () => {
  const { pipeline, runs } = open(10)
  let release
  runs.depth.mockImplementation(() => new Promise((resolve) => (release = resolve)))
  const run = pipeline.runComputeDepthMaps({ quality: 'low' })
  lodWait.value = { cloudId: 'c', name: 'Dense', points: 1e8 }
  expect(render(pipeline.progressLabel.value)).toBe('Waiting for the point cloud index of "Dense"')
  lodWait.value = null
  release()
  await run
})

describe('a workflow', () => {
  it('counts as running between two stages, and not while it waits for the user', async () => {
    const { pipeline, workflow } = open(2, { limits: null, dispatch: vi.fn() })
    vi.spyOn(useImagesStore(), 'estimateImageQuality').mockResolvedValue()
    const recipe = createWorkflow('Checked', ['image-quality', 'auto-mask'])
    recipe.defaults.warningPolicy = 'continue'
    const run = workflow.workflowRunner.start(recipe)
    await vi.waitFor(() => expect(pipeline.progressComplete.value).toBe(true))
    expect(runLocked.value).toBe(true)
    expect(pipeline.progress.open('Importing Cloud', 1, null, { source: 'Import' })).toBe(null)
    await vi.waitFor(() => expect(workflow.workflowRunner.pause.value?.kind).toBe('interactive'))
    expect(runLocked.value).toBe(false)
    workflow.workflowRunner.respond('stop')
    await run
    expect(runLocked.value).toBe(false)
  })
})

describe('the accuracy of the GCPs', () => {
  function marked() {
    const host = open(10)
    const gcps = useGcpsStore()
    const gcp = { id: 'g', name: 'GCP1', role: 'control', enabled: true, x: 1, y: 2, z: 3 }
    gcps.gcps = [{ ...gcp, observations: [{ imageId: 0, px: 1, py: 1 }] }]
    return { ...host, gcps }
  }

  it('is asked before the first adjustment only, and set on the points', async () => {
    const { pipeline, gcps, runs } = marked()
    const set = vi.spyOn(gcps, 'setGcpAccuracyPreset')
    const modals = useModalsStore()
    const run = pipeline.runReconstruct({})
    await vi.waitFor(() => expect(modals.gcpAccuracyQuestion?.points).toEqual([{ id: 'g', name: 'GCP1' }]))
    expect(runs.sparse).not.toHaveBeenCalled()
    modals.answerGcpAccuracy({ preset: 'rtk-fixed' })
    expect(await run).toMatchObject({ ok: true })
    expect(set).toHaveBeenCalledWith('g', 'rtk-fixed')
    await pipeline.runReconstruct({})
    expect(modals.gcpAccuracyQuestion).toBeNull()
    expect(runs.sparse).toHaveBeenCalledTimes(2)
  })

  it('leaves the model as it is when the question is closed', async () => {
    const { pipeline, runs } = marked()
    const run = pipeline.runReconstruct({})
    const modals = useModalsStore()
    await vi.waitFor(() => expect(modals.gcpAccuracyQuestion).not.toBeNull())
    modals.answerGcpAccuracy(null)
    expect(await run).toMatchObject({ ok: false, cancelled: true })
    expect(runs.sparse).not.toHaveBeenCalled()
  })
})

describe('where a project with limits starts', () => {
  it("takes their memory budget, and keeps a change to the project's own", async () => {
    const { projects } = open(1)
    const settings = useComputeSettings()
    projects.projects = [{ id: 'p', dataset: { limits: { ...LIMITS, memBudgetGb: 0.5 } } }]
    expect(settings.memBudgetGb.value).toBe(0.5)
    settings.setMemBudgetGb(1)
    expect(settings.memBudgetGb.value).toBe(1)
    projects.currentProjectId = null
    // The user's own again: automatic, on a browser that reports no memory.
    expect(settings.memBudgetGb.value).toBe(5)
  })

  it('takes their detail and mesh quality in the dialogs and in new workflow blocks', () => {
    open(1, { limits: { ...LIMITS, detail: 'low' } })
    expect(useDialogSettings('depth-maps', DEPTHMAP_DEFAULTS).settings.value.quality).toBe('low')
    expect(useDialogSettings('mesh', MESH_DEFAULTS).settings.value).toMatchObject(MESH_PRESETS.low)
    expect(createWorkflowBlock('compute-depth').settings.quality).toBe('low')
    expect(createWorkflowBlock('gen-mesh').settings.preset).toBe('low')
  })
})
