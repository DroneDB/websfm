// The command and the end of a workflow, over the real stores and an in-memory storage.
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryDirectory, storageNavigator, treeOf } from '../stores/testOpfs.js'
import * as opfs from '../utils/opfs.js'
import { discardAllPersistenceFailures, flushPersistence, persistenceLock } from '../utils/persistence.js'
import { useImagesStore } from '../stores/useImagesStore.js'
import { useProjectsStore } from '../stores/useProjectsStore.js'
import { useReconstructionStore } from '../stores/useReconstructionStore.js'
import { useIntermediateFiles } from './useIntermediateFiles.js'
import { confirmDialog } from './useConfirmations.js'
import { usePipeline } from './usePipeline.js'
import { stepRunning } from './useRunLock.js'
import { useWorkflowRunner } from './useWorkflowRunner.js'
import { stagesWorkflow } from '../core/help/console.js'
import { useUiSettings } from './useUiSettings.js'

vi.mock('./useConfirmations.js', async (importOriginal) => ({ ...(await importOriginal()), confirmDialog: vi.fn() }))
vi.mock('../utils/persistence.js', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, flushPersistence: vi.fn(real.flushPersistence) }
})

const completed = {
  outcome: 'completed',
  selection: false,
  blocks: ['compute-depth', 'dense'].map((type) => ({ type, status: 'completed' })),
}

async function saveInputs() {
  for (const uuid of ['own', 'imported']) {
    await opfs.saveDescriptors('p1', uuid, new Uint8Array(128))
    await opfs.saveKeypoints('p1', uuid, { data: new Float32Array(6) })
  }
  await opfs.saveDepthPlane('p1', 'own', { depth: new Uint8Array(40), cost: new Uint8Array(10) })
  await opfs.commitDepthIndex('p1', { version: 1, maps: [{ uuid: 'own' }] })
  await opfs.saveDepth('p1', 'own', new Blob(['preview']))
  await opfs.saveRunJournal('p1', { stage: 'depth', done: [] })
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
    detectSettings: { maxDim: 100, maskKey: null },
    meta: { width: 100, height: 100 },
    url: 'data:,photo',
    computeUrl: 'data:,photo',
  }
  useImagesStore().images = [
    { id: 'i1', uuid: 'own', name: 'own.jpg', ...record },
    { id: 'i2', uuid: 'imported', name: 'imported.jpg', ...record, detectSettings: { source: 'colmap' } },
  ]
  await saveInputs()
})
afterEach(() => {
  stepRunning.value = false
  useUiSettings().setDeleteIntermediates(false)
  vi.unstubAllGlobals()
  discardAllPersistenceFailures()
})

const files = async () =>
  Object.keys(await treeOf(root))
    .map((path) => path.replace('websfm/projects/p1/', ''))
    .sort()

// The runs of the window, whose slot a deletion shuts.
const pipeline = () => usePipeline({ images: ref([]) })

const KEPT = ['depthmaps/own.png', 'descriptors/imported.u8', 'keypoints/imported.bin', 'keypoints/own.bin']
const all = () =>
  [...KEPT, 'depthmaps/index.json', 'depthmaps/own.cost.bin', 'depthmaps/own.depth.bin', 'descriptors/own.u8']
    .concat('internal/runs/depth.json')
    .sort()

describe('after a complete workflow', () => {
  it('offers it, and the workflow ends without the answer', async () => {
    const asked = new Promise((resolve) => vi.mocked(confirmDialog).mockImplementation(() => new Promise(resolve)))
    await useIntermediateFiles().afterWorkflow(completed)
    await asked
    expect(await files()).toEqual(all())
  })
  it('deletes nothing without a yes', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(false)
    await useIntermediateFiles().offer()
    expect(confirmDialog).toHaveBeenCalledTimes(1)
    expect(await files()).toEqual(all())
  })
  it('deletes on a yes what a later step makes again, and keeps the rest', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    const recon = useReconstructionStore()
    recon.depthMapsMeta = [{ uuid: 'own' }]
    await useIntermediateFiles().offer()
    expect(await files()).toEqual(KEPT)
    expect(recon.depthMapCount).toBe(0)
  })
  it('takes a yes for the files it was about, not for those written since', async () => {
    vi.mocked(confirmDialog).mockImplementation(async () => {
      await opfs.saveDescriptors('p1', 'own', new Uint8Array(128))
      return true
    })
    await useIntermediateFiles().offer()
    expect(await files()).toEqual([...KEPT, 'descriptors/own.u8'].sort())
  })
  it('withdraws the offer when a run starts, and leaves its files', async () => {
    const real = await vi.importActual('./useConfirmations.js')
    let run = null
    vi.mocked(confirmDialog).mockImplementation((question) => {
      const answer = real.confirmDialog(question)
      run = pipeline().progress.open('Dense Model', 1, null)
      return answer
    })
    await useIntermediateFiles().offer()
    expect(run).not.toBeNull()
    expect(real.confirmOpen.value).toBe(false)
    expect(await files()).toEqual(all())
    await run.close()
  })
  it('deletes without asking when the setting says so', async () => {
    useUiSettings().setDeleteIntermediates(true)
    await useIntermediateFiles().afterWorkflow(completed)
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(await files()).toEqual(KEPT)
  })
  it.each(['the setting', 'a yes'])('lets the inputs of an orthophoto go by %s only once it is on disk', async (by) => {
    const left = []
    root = memoryDirectory('', { onChange: (dir) => left.push(dir.copy()) })
    vi.stubGlobal('navigator', storageNavigator(root))
    await saveInputs()
    vi.mocked(confirmDialog).mockResolvedValue(true)
    useUiSettings().setDeleteIntermediates(by === 'the setting')
    const { afterWorkflow, offer } = useIntermediateFiles()
    left.length = 0
    // As its step leaves it: still being written, for as long as nobody waits for it.
    let write
    const held = new Promise((resolve) => (write = resolve))
    persistenceLock('product:p1:ortho-1', () => held)
    const wait = vi.mocked(flushPersistence).getMockImplementation()
    vi.mocked(flushPersistence).mockImplementationOnce(() => (write(), wait()))
    opfs.saveProduct('p1', 'ortho', { id: 'ortho-1', width: 1, height: 1, cog: new Blob(['cog']) })
    await (by === 'the setting' ? afterWorkflow(completed) : offer())
    write()
    const crashes = await Promise.all(left.map((dir) => treeOf(dir)))
    const has = (tree, path) => `websfm/projects/p1/${path}` in tree
    expect(crashes.some((tree) => !has(tree, 'depthmaps/own.depth.bin'))).toBe(true)
    for (const tree of crashes)
      expect(has(tree, 'products/ortho-1.json') || has(tree, 'depthmaps/own.depth.bin')).toBe(true)
  })
  it('keeps the inputs of a product that could not be saved, except for the command', async () => {
    useUiSettings().setDeleteIntermediates(true)
    vi.mocked(confirmDialog).mockResolvedValue(true)
    await expect(opfs.saveProduct('p1', 'ortho', { id: 'ortho-1' })).rejects.toThrow()
    const { afterWorkflow, offer, requestDeletion } = useIntermediateFiles()
    await afterWorkflow(completed)
    await offer()
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(await files()).toEqual(all())
    expect(await requestDeletion()).toBe(true)
    expect(await files()).toEqual(KEPT)
  })
  it('keeps the maps of a step typed alone, which the next one may read', async () => {
    useUiSettings().setDeleteIntermediates(true)
    const runner = useWorkflowRunner({
      state: ref({ sparse: true, depthMaps: true, dense: true }),
      runAutomated: vi.fn(),
      openInteractive: vi.fn(),
      recordRun: vi.fn(),
      holdBuilds: () => () => {},
      afterRun: useIntermediateFiles().afterWorkflow,
    })
    expect(await runner.start(stagesWorkflow([{ id: 'dense', settings: {} }], 'dense'))).toBe(true)
    expect(await files()).toEqual(all())
    expect(await runner.start(stagesWorkflow([{ id: 'compute-depth' }, { id: 'dense' }], 'depth dense'))).toBe(true)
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
  it('is refused while a step runs', async () => {
    stepRunning.value = true
    expect(await useIntermediateFiles().requestDeletion()).toBeFalsy()
    expect(confirmDialog).not.toHaveBeenCalled()
    expect(await files()).toEqual(all())
  })
  it.each([
    ['measures', () => vi.spyOn(useImagesStore(), 'probeImageSources')],
    ['asks', () => vi.mocked(confirmDialog)],
    ['deletes the maps', () => vi.spyOn(opfs, 'deleteDepthPlanes')],
    ['deletes the descriptors', () => vi.spyOn(opfs, 'deleteDescriptors')],
  ])('lets no run start while it %s', async (_, at) => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    const { progress } = pipeline()
    const spy = at()
    const work = spy.getMockImplementation() ?? (async () => {})
    let run = 'not tried'
    spy.mockImplementation(async (...args) => {
      run = progress.open('Dense Model', 1, null)
      return (await work(...args)) ?? true
    })
    expect(await useIntermediateFiles().requestDeletion()).toBe(true)
    expect(run).toBeNull()
    spy.mockRestore()
    // The slot is free again.
    run = progress.open('Dense Model', 1, null)
    expect(run).not.toBeNull()
    await run.close()
  })
  it('keeps the descriptors of a photo that can no longer be read', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    Object.assign(useImagesStore().images[0], { url: null, computeUrl: null })
    await useIntermediateFiles().requestDeletion()
    expect(await files()).toEqual([...KEPT, 'descriptors/own.u8'].sort())
  })
  it('that fails lets the runs go only when no file is being deleted any more', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    const images = useImagesStore()
    images.images = [...images.images, { ...images.images[0], id: 'i3', uuid: 'other', name: 'other.jpg' }]
    await opfs.saveDescriptors('p1', 'other', new Uint8Array(128))
    const { progress } = pipeline()
    let run = 'not tried'
    const spy = vi.spyOn(opfs, 'deleteDescriptors').mockImplementation(async (_p, uuid) => {
      if (uuid === 'own') throw new Error('disk')
      // Long after the error could have reached the lock.
      for (let turn = 0; turn < 200; turn++) await null
      run = progress.open('Match Features', 1, null)
    })
    await expect(useIntermediateFiles().requestDeletion()).rejects.toThrow('disk')
    spy.mockRestore()
    expect(run).toBeNull()
  })
  it('cut short, leaves no stopped run that would continue from deleted maps', async () => {
    vi.mocked(confirmDialog).mockResolvedValue(true)
    const spy = vi.spyOn(opfs, 'deleteDepthPlanes').mockRejectedValue(new Error('tab closed'))
    await expect(useIntermediateFiles().requestDeletion()).rejects.toThrow('tab closed')
    spy.mockRestore()
    expect(await opfs.loadRunJournal('p1', 'depth')).toBeNull()
    const run = pipeline().progress.open('Dense Model', 1, null)
    expect(run).not.toBeNull()
    await run.close()
  })
})
