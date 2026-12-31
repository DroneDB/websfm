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
import { fitDepthQuality } from '../core/dense/depthMap.js'
import { workingPixels } from '../core/dense/memBudget.js'
import { journalKey } from '../core/runJournal.js'
import { confirmDialog } from './useConfirmations.js'
import { useComputeSettings } from './useComputeSettings.js'
import { useDialogSettings } from './useDialogSettings.js'
import { usePipelineHost } from './usePipelineHost.js'
import { runLocked, withoutRuns } from './useRunLock.js'

vi.mock('./useConfirmations.js', async (original) => ({ ...(await original()), confirmDialog: vi.fn() }))

const LIMITS = { memBudgetGb: 2, maxGigapixels: 0.087, detail: 'medium', meshQuality: 'low' }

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
    detect: vi.spyOn(useImagesStore(), 'detectAll').mockResolvedValue(),
    mesh: vi.spyOn(recon, 'generateMesh').mockResolvedValue(),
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

  it('counts only the photos the alignment placed for the depth maps', async () => {
    const { pipeline, runs } = open(80)
    const placed = new Map(Array.from({ length: 60 }, (_, i) => [`u${i}`, {}]))
    useReconstructionStore().clouds = [{ id: 's', kind: 'sparse', cameras: placed, points: [] }]
    await pipeline.runComputeDepthMaps({ quality: 'medium' })
    expect(runs.depth).toHaveBeenCalledOnce()
  })

  // High was kept for these photos, by a computer that takes it.
  it.each([
    ['kept as it is within the limits', { ...LIMITS, maxGigapixels: 1 }, 'high'],
    ['chosen again past them', LIMITS, null],
  ])('is no kept detail of an automatic run: %s', async (_, limits, kept) => {
    const { pipeline, runs, projects } = open(60, { limits })
    const recon = useReconstructionStore()
    const uuids = useImagesStore().images.map((im) => im.uuid)
    const R = [[1, 0, 0], [0, 1, 0], [0, 0, 1]] // prettier-ignore
    const camera = { R, t: [0, 0, 0], K: { fx: 4000, fy: 4000, cx: 2736, cy: 1824 } }
    recon.clouds = [{ id: 's', kind: 'sparse', cameras: new Map(uuids.map((uuid) => [uuid, camera])), points: [] }]
    const work = journalKey({ photos: [...uuids].sort(), region: null })
    projects.projects[0].depthDetail = { detail: 'high', work }
    expect(recon.keptDepthDetail()).toBe(kept)
    await pipeline.runComputeDepthMaps({ quality: 'auto' })
    expect(runs.depth).toHaveBeenCalledOnce()
  })

  // The one photo of 20 MP is not placed, so it gets no map and does not set the size of the others'.
  it.each([
    ['medium', 'started'],
    ['high', 'stopped'],
  ])('measures the placed photos at the size Depth Maps gives them, at %s: %s', async (quality, outcome) => {
    const { pipeline, runs } = open(81)
    const [, ...small] = useImagesStore().images
    for (const im of small) im.meta = { width: 2736, height: 1824 }
    const recon = useReconstructionStore()
    recon.clouds = [{ id: 's', kind: 'sparse', cameras: new Map(small.map((im) => [im.uuid, {}])), points: [] }]
    const sizes = small.map((im) => im.meta)
    const { maxDim } = fitDepthQuality({ quality, sizes, budget: Infinity })
    const fits =
      sizes.reduce((sum, s) => sum + workingPixels(s.width, s.height, maxDim), 0) <= LIMITS.maxGigapixels * 1e9
    expect(fits).toBe(outcome === 'started')

    await pipeline.runComputeDepthMaps({ quality })
    expect(runs.depth).toHaveBeenCalledTimes(fits ? 1 : 0)
    // The same for a later step, from the maps there are.
    recon.depthMapsMeta = small.map((im) => ({ uuid: im.uuid, width: maxDim, height: (maxDim * 2) / 3 }))
    const dem = await pipeline.runGenerateDem({})
    expect(dem.reason?.includes('Medium detail fits') ?? false).toBe(!fits)
  })

  it('is stopped before the detection when Sparse Model could not take the features', async () => {
    const { pipeline, workflow, runs } = open(700, { limits: { ...LIMITS, maxGigapixels: 1 } })
    const settings = { maxKeypoints: 10_000, overwrite: true }
    // Unattended, the reason names the number to set.
    workflow.workflowRunner.running.value = true
    const { reason } = await pipeline.runDetect(settings)
    expect(reason).toContain('million keypoints')
    expect(confirmDialog).not.toHaveBeenCalled()

    workflow.workflowRunner.running.value = false
    confirmDialog.mockResolvedValueOnce(true)
    expect(await pipeline.runDetect(settings)).toMatchObject({ ok: false, reason })
    await vi.waitFor(() => expect(runs.detect).toHaveBeenCalledOnce())
    const cap = runs.detect.mock.calls[0][0].maxKeypoints
    expect(cap).toBeLessThan(10_000)
    expect(reason).toContain(cap.toLocaleString('en'))
  })

  it('counts the features that photos keep as they are', async () => {
    const { pipeline, runs } = open(700, { limits: { ...LIMITS, maxGigapixels: 1 } })
    useImagesStore().images[0].kpStatus = null
    await pipeline.runDetect({ maxKeypoints: 10_000 })
    expect(runs.detect).toHaveBeenCalledOnce()
  })

  it('counts a selection that is detected again as new, and the others as they are', async () => {
    const { pipeline, runs } = open(700, { limits: { ...LIMITS, maxGigapixels: 1 } })
    const ids = useImagesStore().images.map((im) => im.id)
    expect((await pipeline.runDetect({ onlyIds: ids })).reason).toContain('million keypoints')
    await pipeline.runDetect({ onlyIds: ids.slice(0, 10), overwrite: true })
    expect(runs.detect).toHaveBeenCalledOnce()
  })

  it('is only told in its result when a workflow runs it', async () => {
    const { pipeline, workflow, runs } = open(280)
    workflow.workflowRunner.running.value = true
    const result = await pipeline.runReconstruct({})
    expect(result.reason).toContain('too large for this computer')
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(runs.sparse).not.toHaveBeenCalled()
    expect(pipeline.progressOpen.value).toBe(false)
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
    // Its next steps may read what a deletion would take.
    const work = vi.fn(async () => 'done')
    expect(await withoutRuns('Deleting', work)).toBeUndefined()
    workflow.workflowRunner.respond('stop')
    await run
    expect(runLocked.value).toBe(false)
    expect(work).not.toHaveBeenCalled()
    expect(await withoutRuns('Deleting', work)).toBe('done')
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
