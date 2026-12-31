import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'

// The jobs that open the progress card themselves, while another run holds it: none starts,
// and the other run keeps its card and the edit lock (usePipeline.js openIfFree).
const jobs = vi.hoisted(() => ({
  coregister: vi.fn(),
  importProject: vi.fn(),
  targets: vi.fn(),
  tool: vi.fn(),
  video: vi.fn(),
}))
const roomForRun = vi.hoisted(() => vi.fn(async () => false))
vi.mock('./useStorageForecast.js', () => ({ useStorageForecast: () => ({ roomForRun }) }))
vi.mock('./useDemCoregistration.js', () => ({ useDemCoregistration: () => ({ run: jobs.coregister }) }))
vi.mock('./useProjectMerge.js', () => ({ useProjectMerge: () => ({ importProjectInto: jobs.importProject }) }))
vi.mock('./useDetectTargets.js', () => ({ useDetectTargets: () => ({ run: jobs.targets }) }))
vi.mock('../core/io/lasStream.js', async (original) => ({ ...(await original()), lasNeedsStreaming: () => true }))
vi.mock('../utils/videoSource.js', () => ({ extractVideoFrames: jobs.video }))

const { usePipelineHost } = await import('./usePipelineHost.js')
const { useDialogRuns } = await import('./useDialogRuns.js')
const { useImportRouting } = await import('./useImportRouting.js')
const { useImagesStore } = await import('../stores/useImagesStore.js')
const { useReconstructionStore } = await import('../stores/useReconstructionStore.js')
const { useLog } = await import('./useLog.js')
const { runLocked } = await import('./useRunLock.js')

beforeEach(() => setActivePinia(createPinia()))

it('no job on the bare progress card starts over another run, nor ends its card', async () => {
  const images = useImagesStore()
  const recon = useReconstructionStore()
  const { pipeline } = usePipelineHost()
  const started = Object.values(jobs)
  for (const [store, name] of [
    [images, 'importMaskFiles'],
    [images, 'estimateImageQuality'],
    [recon, 'generateReflectanceMap'],
  ])
    started.push(vi.spyOn(store, name).mockResolvedValue(null))
  const importStreamedCloud = vi.fn(async () => null)
  started.push(importStreamedCloud)
  const runs = useDialogRuns({ pipeline: { ...pipeline, exportProgress: pipeline.progress } })
  const routing = useImportRouting({
    progress: pipeline.progress,
    importCloud: vi.fn(),
    importStreamedCloud,
    addImages: vi.fn(),
    activateTab: vi.fn(),
  })
  const las = new Uint8Array(400)
  las.set([76, 65, 83, 70]) // LASF
  const calls = [
    () => runs.onMaskFilesImport({ files: [], imageIds: [] }),
    () => runs.onImageQualityEstimate([]),
    () => runs.onProductToolRun(jobs.tool, {}),
    () => runs.onReflectanceRun({}),
    () => runs.onCoregisterRun({}),
    () => runs.onImportProject('p'),
    () => runs.onDetectTargetsRun({ settings: {}, plan: { photos: [] } }),
    () => routing.openCloudImport(new File([las], 'big.las')),
    () => routing.onVideoImport({ file: new File([], 'a.mp4'), times: [0], settings: {} }),
  ]
  const run = pipeline.progress.open('Building DEM', 1, null, { source: 'Products' })
  for (const [i, call] of calls.entries()) {
    const lines = useLog().entries.value.length
    await call()
    expect(useLog().entries.value.length, `job ${i}`).toBe(lines + 1)
    expect(useLog().entries.value.at(-1).message).toContain('not started while "Building DEM" runs')
    expect(pipeline.progressTitle.value).toBe('Building DEM')
    expect(pipeline.progressOpen.value).toBe(true)
    expect(runLocked.value).toBe(true)
  }
  for (const job of started) expect(job).not.toHaveBeenCalled()
  await run.close(false)
  expect(runLocked.value).toBe(false)
})

it('an orthophoto asks for room for its grid and for the photos the model places', async () => {
  const recon = useReconstructionStore()
  const size = (width, height) => ({ meta: { width, height } })
  useImagesStore().images = [
    { uuid: 'a', ...size(4000, 3000) },
    { uuid: 'b', ...size(800, 600) },
  ]
  recon.clouds = [{ id: 's', kind: 'sparse', cameras: new Map([['a', {}]]), points: [] }]
  const grid = { width: 600, height: 400, gsd: 0.08, photoGsd: 0.02 }
  vi.spyOn(recon, 'estimateRasterSize').mockResolvedValue({ ...grid, unit: 'm' })
  const run = vi.spyOn(recon, 'generateOrtho')
  await useDialogRuns({ pipeline: usePipelineHost().pipeline }).onOrthoRun({})
  expect(roomForRun).toHaveBeenCalledWith('ortho', { ...grid, photos: [{ width: 4000, height: 3000 }] })
  expect(run).not.toHaveBeenCalled()
})

it.each([
  ['the automatic one the dialog showed', { quality: 'auto' }, 'high', null, 2000],
  ['the automatic one the project keeps', { quality: 'auto' }, null, 'high', 2000],
  ['the least an automatic one takes', { quality: 'auto' }, null, null, 1000],
  ['the one picked', { quality: 'low' }, null, 'high', 500],
])('depth maps ask for room at their detail: %s', async (_, settings, shown, kept, maxDim) => {
  const recon = useReconstructionStore()
  const photo = { uuid: 'a', name: 'a', meta: { width: 4000, height: 3000 } }
  useImagesStore().images = [photo]
  recon.clouds = [{ id: 's', kind: 'sparse', cameras: new Map([['a', {}]]), points: [] }]
  vi.spyOn(recon, 'keptDepthDetail').mockReturnValue(kept)
  const { onDepthMapsRun } = useDialogRuns({ pipeline: usePipelineHost().pipeline })
  await onDepthMapsRun(settings, shown)
  expect(roomForRun).toHaveBeenLastCalledWith('depth', { sizes: [{ width: 4000, height: 3000 }], maxDim })
})
