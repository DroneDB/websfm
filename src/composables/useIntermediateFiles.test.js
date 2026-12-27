// The command and the end of a workflow, over the real stores and an in-memory storage.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryDirectory, storageNavigator, treeOf } from '../stores/testOpfs.js'
import * as opfs from '../utils/opfs.js'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import { useIntermediateFiles } from './useIntermediateFiles.js'
import { confirmDialog } from './useConfirmations.js'
import { stepRunning } from './useRunLock.js'
import { useUiSettings } from './useUiSettings.js'

vi.mock('./useConfirmations.js', async (importOriginal) => ({ ...(await importOriginal()), confirmDialog: vi.fn() }))

const completed = {
  outcome: 'completed',
  selection: false,
  blocks: ['compute-depth', 'dense'].map((type) => ({ type, status: 'completed' })),
}

let root
beforeEach(async () => {
  root = memoryDirectory()
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  vi.mocked(confirmDialog).mockReset()
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'p1'
  const record = {
    kpStatus: 'done',
    kpCount: 1,
    detectScale: 1,
    detectSettings: { maxDim: 100 },
    meta: { width: 100, height: 100 },
  }
  useImagesStore().images = [
    { id: 'i1', uuid: 'own', name: 'own.jpg', ...record },
    { id: 'i2', uuid: 'imported', name: 'imported.jpg', ...record, detectSettings: { source: 'colmap' } },
  ]
  for (const uuid of ['own', 'imported']) {
    await opfs.saveDescriptors('p1', uuid, new Uint8Array(128))
    await opfs.saveKeypoints('p1', uuid, { data: new Float32Array(6) })
  }
  await opfs.saveDepthPlane('p1', 'own', { depth: new Uint8Array(40), cost: new Uint8Array(10) })
  await opfs.commitDepthIndex('p1', { version: 1, maps: [{ uuid: 'own' }] })
  await opfs.saveDepth('p1', 'own', new Blob(['preview']))
  await opfs.saveRunJournal('p1', { stage: 'depth', done: [] })
})
afterEach(() => {
  stepRunning.value = false
  useUiSettings().setDeleteIntermediates(false)
  vi.unstubAllGlobals()
})

const files = async () =>
  Object.keys(await treeOf(root))
    .map((path) => path.replace('websfm/projects/p1/', ''))
    .sort()

const KEPT = ['depthmaps/own.png', 'descriptors/imported.u8', 'keypoints/imported.bin', 'keypoints/own.bin']
const all = () =>
  [...KEPT, 'depthmaps/index.json', 'depthmaps/own.cost.bin', 'depthmaps/own.depth.bin', 'descriptors/own.u8']
    .concat('internal/runs/depth.json')
    .sort()

describe('after a complete workflow', () => {
  it('asks, and deletes nothing without a yes', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(false)
    await useIntermediateFiles().afterWorkflow(completed)
    expect(confirmDialog).toHaveBeenCalledTimes(1)
    expect(await files()).toEqual(all())
  })
  it('deletes on a yes what a later step makes again, and keeps the rest', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    const recon = useReconstructionStore()
    recon.depthMapsMeta = [{ uuid: 'own' }]
    await useIntermediateFiles().afterWorkflow(completed)
    expect(await files()).toEqual(KEPT)
    expect(recon.depthMapCount).toBe(0)
  })
  it('deletes without asking when the setting says so', async () => {
    useUiSettings().setDeleteIntermediates(true)
    await useIntermediateFiles().afterWorkflow(completed)
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(await files()).toEqual(KEPT)
  })
  it.each(['failed', 'stopped'])('deletes and asks nothing after a %s run', async (outcome) => {
    useUiSettings().setDeleteIntermediates(true)
    await useIntermediateFiles().afterWorkflow({ ...completed, outcome })
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(await files()).toEqual(all())
  })
})

describe('the command', () => {
  it('offers the same at any time', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    expect(await useIntermediateFiles().requestDeletion()).toBe(true)
    expect(await files()).toEqual(KEPT)
    // With nothing left there is nothing to ask.
    expect(await useIntermediateFiles().requestDeletion()).toBe(false)
    expect(confirmDialog).toHaveBeenCalledTimes(1)
  })
  it('is refused while a step runs, also one that started while it asked', async () => {
    stepRunning.value = true
    expect(await useIntermediateFiles().requestDeletion()).toBe(false)
    expect(confirmDialog).not.toHaveBeenCalled()
    stepRunning.value = false
    vi.mocked(confirmDialog).mockImplementation(async () => (stepRunning.value = true))
    expect(await useIntermediateFiles().requestDeletion()).toBe(false)
    expect(await files()).toEqual(all())
  })
})
