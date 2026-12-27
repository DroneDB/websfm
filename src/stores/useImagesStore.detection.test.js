import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImagesStore } from './useImagesStore.js'
import { useProjectsStore } from './useProjectsStore.js'
import { useModelsStore } from './useModelsStore.js'
import { detectKeypoints } from '../workers/computeClient.js'
import { photoUrl } from '../utils/photoSource.js'
vi.mock('../workers/computeClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  POOL_SIZE: 4,
  detectKeypoints: vi.fn(),
}))
beforeEach(() => {
  setActivePinia(createPinia())
  vi.resetAllMocks()
  useProjectsStore().persistenceAvailable = false
})
const result = () => ({ keypoints: [{ x: 1, y: 2 }], descriptors: new Float32Array(128), ms: 1 })
function setup(n = 6) {
  const store = useImagesStore()
  store.images = Array.from({ length: n }, (_, i) => ({
    id: `i${i}`,
    uuid: `u${i}`,
    name: `${i}.png`,
    url: `blob:${i}`,
    meta: { width: 1200, height: 1200 },
    kpStatus: null,
  }))
  return store
}
it('runs four SIFT jobs at once and reports each completion once', async () => {
  const store = setup(),
    progress = vi.fn()
  const files = store.images.map((img) => new File(['photo'], img.name))
  store.images.forEach((img, i) => (img.url = photoUrl(files[i])))
  let active = 0,
    peak = 0
  detectKeypoints.mockImplementation(async () => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 5))
    active--
    return result()
  })
  await store.detectAll({ maxDim: 1200 }, undefined, progress)
  expect(peak).toBe(4)
  // Each job got the stored file of its photo, not a URL to copy the bytes from.
  expect(detectKeypoints.mock.calls.map(([photo]) => files.indexOf(photo))).toEqual([0, 1, 2, 3, 4, 5])
  expect(progress.mock.calls.map((c) => c[0])).toEqual([1, 2, 3, 4, 5, 6])
  expect(store.images.every((i) => i.kpStatus === 'done')).toBe(true)
})
it('leaves a photo whose original is missing as it was', async () => {
  const store = setup(2)
  Object.assign(store.images[0], { sourceMissing: true, kpStatus: 'done', kpCount: 7 })
  detectKeypoints.mockImplementation(async () => result())
  await store.detectAll({ overwrite: true, maxDim: 1200 })
  await store.detectOne('i0', { maxDim: 1200 })
  expect(detectKeypoints).toHaveBeenCalledTimes(1)
  expect(store.images[0]).toMatchObject({ kpStatus: 'done', kpCount: 7 })
})
it('cancels all in-flight jobs without counting them or pulling more work', async () => {
  const store = setup(),
    progress = vi.fn()
  let cancelled = false
  const pending = []
  detectKeypoints.mockImplementation(() => new Promise((resolve) => pending.push(resolve)))
  const run = store.detectAll({ maxDim: 1200 }, undefined, progress, () => cancelled)
  await vi.waitFor(() => expect(pending).toHaveLength(4))
  cancelled = true
  pending.forEach((resolve) => resolve(result()))
  await run
  expect(detectKeypoints).toHaveBeenCalledTimes(4)
  expect(progress).not.toHaveBeenCalled()
  expect(store.images.every((i) => i.kpStatus === null)).toBe(true)
})
it('keeps learned detection serial and continues past an individual SIFT failure', async () => {
  const store = setup(3)
  vi.spyOn(useModelsStore(), 'ensureReady').mockResolvedValue(true)
  let active = 0,
    peak = 0
  detectKeypoints.mockImplementation(async () => {
    active++
    peak = Math.max(peak, active)
    await Promise.resolve()
    active--
    return result()
  })
  await store.detectAll({ detector: 'superpoint' })
  expect(peak).toBe(1)
  detectKeypoints.mockRejectedValueOnce(new Error('decode failed'))
  await store.detectAll({ overwrite: true, maxDim: 1200 })
  expect(store.images[0].kpStatus).toBe('error')
  expect(store.images.slice(1).every((i) => i.kpStatus === 'done')).toBe(true)
})
it('drops the in-memory descriptors once a persistent project has saved them, keeps them if the save fails', async () => {
  const opfs = await import('../utils/opfs.js')
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'p1'
  const failFor = 'u1'
  let settle
  const saved = new Promise((resolve) => {
    settle = resolve
  })
  let calls = 0
  vi.spyOn(opfs, 'saveKeypoints').mockResolvedValue()
  vi.spyOn(opfs, 'saveColors').mockResolvedValue()
  vi.spyOn(opfs, 'saveDescriptors').mockImplementation(async (pid, uuid) => {
    if (++calls === 2) settle()
    if (uuid === failFor) throw new Error('quota')
  })
  const store = setup(2)
  detectKeypoints.mockImplementation(async () => result())
  await store.detectAll({ maxDim: 1200 })
  await saved
  await new Promise((r) => setTimeout(r, 0))
  expect(store.images[0].kpStatus).toBe('done')
  expect(store.images[0].descriptors).toBeNull()
  expect(store.images[1].descriptors).toBeInstanceOf(Float32Array)
})

it('keeps a fresh detection resident and pinned until both keypoint sidecars are saved', async () => {
  const opfs = await import('../utils/opfs.js')
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'p1'
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  vi.spyOn(opfs, 'saveKeypoints').mockImplementation(() => gate)
  vi.spyOn(opfs, 'saveColors').mockResolvedValue()
  vi.spyOn(opfs, 'saveDescriptors').mockResolvedValue()
  vi.spyOn(opfs, 'writeProject').mockResolvedValue()
  const store = setup(1)
  detectKeypoints.mockResolvedValue({
    keypoints: { data: new Float32Array(12), rgb: null },
    descriptors: new Float32Array(256),
    ms: 1,
  })
  await store.detectAll({ maxDim: 1200 })
  const img = store.images[0]
  expect(img).toMatchObject({ kpStatus: 'done', kpCount: 2, kpRev: 1 })
  expect(img.keypoints).toBeUndefined()
  expect(store.residentKeypoints(img).length).toBe(2)
  expect(store.keypointCacheStats()).toMatchObject({ pinned: 1, pinnedBytes: 48 })
  release()
  await vi.waitFor(() => expect(store.keypointCacheStats().pinned).toBe(0))
  expect(store.residentKeypoints(img).length).toBe(2) // still resident, now evictable
})

// Descriptors deleted with the intermediate files, on a photo detected by WebSfM.
function deleted(store) {
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = 'p1'
  for (const img of store.images)
    Object.assign(img, {
      kpStatus: 'done',
      kpCount: 1,
      detectScale: 0.5,
      detectSettings: { maxDim: 600, maxKeypointsEffective: 700, maxOrientations: 2, contrastThreshold: 0.01 },
    })
}

it('makes deleted descriptors again, and writes them only for the same keypoints', async () => {
  const opfs = await import('../utils/opfs.js')
  const store = setup(3)
  deleted(store)
  const stored = new Float32Array([1, 2, 0.1, 0.2, 3, 4])
  vi.spyOn(opfs, 'listDescriptorFiles').mockResolvedValue(new Set(['u2']))
  vi.spyOn(opfs, 'loadKeypoints').mockResolvedValue(stored)
  vi.spyOn(opfs, 'loadColors').mockResolvedValue(null)
  const save = vi.spyOn(opfs, 'saveDescriptors').mockResolvedValue()
  const descriptors = new Uint8Array(128)
  detectKeypoints.mockImplementation(async (url) => ({
    // The second photo detects another keypoint than the one on record.
    keypoints: { data: url === 'blob:1' ? stored.map((v) => v + 1) : stored.slice() },
    descriptors,
  }))
  const result = await store.restoreDescriptors(store.images)
  expect(result).toEqual({ made: 1, failed: ['1.png'], cancelled: false })
  expect(save.mock.calls).toEqual([['p1', 'u0', descriptors]])
  expect(detectKeypoints).toHaveBeenCalledTimes(2)
  expect(detectKeypoints.mock.calls[0][1]).toMatchObject({ maxDim: 600, maxKeypoints: 700, maxOrientations: 2 })
})

it.each([
  ['its original is not here', { sourceMissing: true }],
  ['it can no longer be read', { previewFailReason: 'source-lost' }],
])('names a photo without descriptors when %s, and detects none', async (_, patch) => {
  const opfs = await import('../utils/opfs.js')
  const store = setup(2)
  deleted(store)
  Object.assign(store.images[1], patch)
  vi.spyOn(opfs, 'listDescriptorFiles').mockResolvedValue(new Set())
  expect(await store.restoreDescriptors(store.images)).toEqual({ made: 0, failed: ['1.png'], cancelled: false })
  expect(detectKeypoints).not.toHaveBeenCalled()
  // An export takes those there are.
  detectKeypoints.mockResolvedValue({ keypoints: { data: new Float32Array(6) }, descriptors: new Uint8Array(128) })
  vi.spyOn(opfs, 'loadKeypoints').mockResolvedValue(new Float32Array(6))
  vi.spyOn(opfs, 'loadColors').mockResolvedValue(null)
  vi.spyOn(opfs, 'saveDescriptors').mockResolvedValue()
  expect(await store.restoreDescriptors(store.images, { evenSome: true })).toMatchObject({ made: 1, failed: ['1.png'] })
})

it('records the mask a photo was detected under', async () => {
  const store = setup(2)
  Object.assign(store.images[0], { mask: { blob: new Blob() }, maskHash: 'm1' })
  detectKeypoints.mockResolvedValue(result())
  await store.detectAll({ maxDim: 1200 })
  expect(store.images[0].detectSettings.maskKey).toBe('m1')
  expect(store.images[1].detectSettings.maskKey).toBeNull()
})

it('detects nothing when no descriptors are missing', async () => {
  const opfs = await import('../utils/opfs.js')
  const store = setup(2)
  deleted(store)
  store.images[1].detectSettings = { source: 'colmap' }
  vi.spyOn(opfs, 'listDescriptorFiles').mockResolvedValue(new Set(['u0']))
  expect(await store.restoreDescriptors(store.images)).toEqual({ made: 0, failed: [], cancelled: false })
  expect(detectKeypoints).not.toHaveBeenCalled()
})
