import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useImagesStore } from './useImagesStore.js'
import { useProjectsStore } from './useProjectsStore.js'
import { useMatchesStore } from './useMatchesStore.js'
import { useModelsStore } from './useModelsStore.js'
import { memoryDirectory, storageNavigator } from './testOpfs.js'
import { useLog } from '../composables/useLog.js'
import { detectKeypoints, resetRun, stopRun, transcodeTiff } from '../workers/computeClient.js'
import { photoUrl } from '../utils/photoSource.js'
import { featureStem, photoOfStem } from '../core/features/featureFiles.js'
vi.mock('../workers/computeClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  POOL_SIZE: 4,
  detectKeypoints: vi.fn(),
  transcodeTiff: vi.fn(),
}))
// No thumbnail worker in Node; an import only asks for one.
vi.mock('../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn() }))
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

describe('while an import still reads its photos', () => {
  afterEach(() => resetRun())

  // Five JPEGs of 1200 × 1200 px as far as their size goes, and two files whose header says none,
  // being imported: nothing of them is read before `read()`.
  function importing() {
    const jpeg = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x04, 0xb0, 0x04, 0xb0, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2]
    let read
    const gate = new Promise((resolve) => (read = resolve))
    const files = Array.from({ length: 7 }, (_, i) => {
      const file = new File([new Uint8Array(i === 1 || i === 2 ? [0] : jpeg)], `${i}.jpg`)
      const slice = file.slice.bind(file)
      file.slice = (...range) => ({ arrayBuffer: () => gate.then(() => slice(...range).arrayBuffer()) })
      return file
    })
    const store = useImagesStore()
    return { store, read, added: store.addImages(files) }
  }

  it('waits for their sizes, then detects those of known size side by side and each other one alone', async () => {
    const { store, read, added } = importing()
    const progress = vi.fn()
    const jobs = []
    let active = 0
    // `beside`: how many jobs ran at once at most while this one did.
    detectKeypoints.mockImplementation(async (_, { maxDim }) => {
      const job = { maxDim, beside: 0 }
      active++
      jobs.push(job)
      for (const other of jobs) if (!other.ended) other.beside = Math.max(other.beside, active)
      await new Promise((resolve) => setTimeout(resolve, 0))
      active--
      job.ended = true
      if (jobs.length === 7) throw new Error('no photo')
      return result()
    })
    const run = store.detectAll({ maxDim: 2400, maxDimMode: 'auto' }, undefined, progress)
    expect(progress.mock.lastCall).toMatchObject([0, 7, { params: { n: 0, total: 7 } }, 0])
    expect(jobs).toEqual([])
    read()
    await Promise.all([run, added])
    expect(progress.mock.calls.findLast((c) => c[0] === 0)).toMatchObject([0, 7, { params: { n: 7, total: 7 } }, 0])
    // Scale with image size: 1,200 px is the photo's own size, 2,400 px the setting without one.
    expect(jobs.map((job) => job.maxDim)).toEqual([1200, 1200, 1200, 1200, 1200, 2400, 2400])
    expect(Math.max(...jobs.slice(0, 5).map((job) => job.beside))).toBe(4)
    expect(jobs.slice(5).map((job) => job.beside)).toEqual([1, 1])
    expect(store.images.map((img) => img.kpStatus)).toEqual(['done', 'done', 'error', 'done', 'done', 'done', 'done'])
  })

  it('the check of the files before a workflow does not wait for them', async () => {
    const { store, read, added } = importing()
    const lost = await store.probeImageSources()
    read()
    await added
    expect(lost).toEqual([])
  })

  it('waits for the pixels of TIFFs whose header says no size, then detects them side by side', async () => {
    let decode
    const pixels = new Promise((resolve) => (decode = resolve))
    transcodeTiff.mockReturnValue(pixels)
    const store = useImagesStore()
    const added = store.addImages(['a.tif', 'b.tif'].map((name) => new File([new Uint8Array(10)], name)))
    let active = 0,
      peak = 0
    detectKeypoints.mockImplementation(async () => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, 0))
      active--
      return result()
    })
    const run = store.detectAll({ maxDim: 1200 })
    await vi.waitFor(() => expect(store.images.every((img) => !img.loading)).toBe(true))
    decode({ displayBlob: new Blob(['d']), computeBlob: new Blob(['c']), width: 1200, height: 1200 })
    await Promise.all([run, added])
    expect(store.images.map((img) => img.kpStatus)).toEqual(['done', 'done'])
    expect(peak).toBe(2)
  })

  it('Cancel ends the wait: nothing is detected, and the import goes on', async () => {
    const { store, read, added } = importing()
    const progress = vi.fn()
    detectKeypoints.mockImplementation(async () => result())
    const run = store.detectAll({ maxDim: 1200 }, undefined, progress)
    stopRun('detection cancelled')
    await expect(run).rejects.toMatchObject({ name: 'AbortError', message: 'detection cancelled' })
    const told = progress.mock.calls.length
    read()
    await added
    expect(progress).toHaveBeenCalledTimes(told)
    expect(detectKeypoints).not.toHaveBeenCalled()
    expect(store.images.map((img) => img.meta?.width)).toEqual([1200, undefined, undefined, 1200, 1200, 1200, 1200])
  })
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
  vi.spyOn(opfs, 'saveDescriptors').mockImplementation(async (pid, stem) => {
    if (++calls === 2) settle()
    if (photoOfStem(stem) === failFor) throw new Error('quota')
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
  let run
  await new Promise((detected) => (run = store.detectAll({ maxDim: 1200 }, null, detected)))
  const img = store.images[0]
  expect(img).toMatchObject({ kpStatus: 'done', kpCount: 2, kpRev: 1 })
  expect(img.keypoints).toBeUndefined()
  expect(store.residentKeypoints(img).length).toBe(2)
  expect(store.keypointCacheStats()).toMatchObject({ pinned: 1, pinnedBytes: 48 })
  release()
  await run
  expect(store.keypointCacheStats().pinned).toBe(0)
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

// A tab that dies while photos are detected again, over an in-memory storage: what was
// written until then is all that the next tab finds.
describe('detecting again in a tab that dies', () => {
  const PROJECT = 'p1'
  const never = new Promise(() => {})
  // `n` keypoints, and descriptors that say so.
  const features = (n) => ({
    keypoints: { data: new Float32Array(6 * n).fill(n), rgb: null },
    descriptors: new Uint8Array(128 * n).fill(n),
    ms: 1,
  })
  let opfs
  beforeEach(async () => {
    vi.restoreAllMocks()
    opfs = await import('../utils/opfs.js')
    vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
    vi.spyOn(opfs, 'loadImageBlob').mockResolvedValue(new Blob(['pixels'], { type: 'image/jpeg' }))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo')
  })
  afterEach(() => vi.unstubAllGlobals())

  async function open() {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.projects = [{ id: PROJECT, name: 'test', sceneType: 'object' }]
    projects.currentProjectId = PROJECT
    const store = useImagesStore()
    const saved = await opfs.readProject(PROJECT)
    if (saved) await store.restoreImages(saved.images, PROJECT)
    await useMatchesStore().restore({ projectId: PROJECT })
    return store
  }
  // Three photos with one keypoint each, all matched, and saved.
  async function detected() {
    const store = await open()
    store.images = Array.from({ length: 3 }, (_, i) => ({
      ...{ id: `i${i}`, uuid: `u${i}`, name: `${i}.jpg`, url: `blob:${i}`, kpStatus: null },
      meta: { width: 1200, height: 1200 },
    }))
    detectKeypoints.mockImplementation(async () => features(1))
    await store.detectAll({ maxDim: 600 })
    const pair = (a, b) => ({ uuidA: `u${a}`, uuidB: `u${b}`, matches: [[0, 0]] })
    await useMatchesStore().importMatches([pair(0, 1), pair(0, 2), pair(1, 2)])
    detectKeypoints.mockReset()
    detectKeypoints.mockImplementation(async () => features(2))
    return store
  }
  const AGAIN = { overwrite: true, maxDim: 1200, _journalMs: 0 }
  // How many keypoints and descriptors the photo's record leads to.
  const onDisk = async (i) => {
    const stem = featureStem((await opfs.readProject(PROJECT)).images[i])
    return [
      (await opfs.loadKeypoints(PROJECT, stem)).length / 6,
      (await opfs.loadDescriptors(PROJECT, stem)).length / 128,
    ]
  }

  // The tab dies once the journal on disk says `then`.
  const diesWhen = (then) =>
    new Promise((dead) => {
      const save = opfs.saveRunJournal
      vi.spyOn(opfs, 'saveRunJournal').mockImplementation(async (project, journal) => {
        await save(project, journal)
        if (then(journal.done)) dead()
      })
    })
  // The write `name` of one photo never ends.
  const hangs = (name, uuid) => {
    const write = opfs[name]
    vi.spyOn(opfs, name).mockImplementation((p, stem, ...rest) =>
      photoOfStem(stem) === uuid ? never : write(p, stem, ...rest),
    )
  }
  async function continued() {
    vi.restoreAllMocks()
    vi.spyOn(opfs, 'loadImageBlob').mockResolvedValue(new Blob(['pixels'], { type: 'image/jpeg' }))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:photo')
    detectKeypoints.mockReset()
    detectKeypoints.mockImplementation(async () => features(2))
    const store = await open()
    await store.detectAll(AGAIN, null, null, null, { resume: await opfs.loadRunJournal(PROJECT, 'detect') })
    return store
  }

  it.each(['saveKeypoints', 'saveDescriptors'])('continues with a photo whose %s had not ended', async (write) => {
    const store = await detected()
    hangs(write, 'u1')
    const dead = diesWhen((done) => done.includes('u1') || done.length === 2)
    store.detectAll(AGAIN)
    await dead
    const next = await continued()
    expect(detectKeypoints).toHaveBeenCalledTimes(1)
    for (const i of [0, 1, 2]) expect(await onDisk(i)).toEqual([2, 2])
    expect(next.images.map((im) => im.kpCount)).toEqual([2, 2, 2])
    expect(await opfs.loadRunJournal(PROJECT, 'detect')).toBeNull()
  })

  it('continues with the photos it was detecting when another one was saved', async () => {
    const store = await detected()
    let calls = 0
    detectKeypoints.mockImplementation(async () => (++calls === 1 ? features(2) : never))
    const dead = diesWhen((done) => done.length === 1)
    store.detectAll(AGAIN)
    await dead
    const next = await continued()
    expect(detectKeypoints).toHaveBeenCalledTimes(2)
    for (const i of [0, 1, 2]) expect(await onDisk(i)).toEqual([2, 2])
    expect(next.images.map((im) => im.kpStatus)).toEqual(['done', 'done', 'done'])
  })

  it('leaves no pair that numbers the old keypoints of a photo beside its new ones', async () => {
    const store = await detected()
    // The matches without the pairs of the photo do not reach the disk before the tab dies.
    vi.spyOn(opfs, 'saveMatchDocument').mockImplementation(() => never)
    const dead = diesWhen((done) => done.length === 2)
    detectKeypoints.mockImplementation(async (url) => (url === 'blob:2' ? never : features(2)))
    store.detectAll(AGAIN)
    await dead
    vi.restoreAllMocks()
    await open()
    expect(await onDisk(0)).toEqual([2, 2])
    expect([...useMatchesStore().matchStore.keys()]).toEqual([])
  })
})

// One closing line per run (docs/conventions.md ▸ The console): what came of the photos.
it('counts only the photos with features, and a run without any as failed', async () => {
  const last = () =>
    useLog()
      // (what the step reserved of the memory comes after it)
      .entries.value.filter((l) => l.source === 'Detection' && !l.message.startsWith('Memory:'))
      .at(-1)
  let store = setup(5)
  let n = 0
  detectKeypoints.mockImplementation(async () => {
    if (n++ < 2) throw new Error('the photo cannot be read')
    return result()
  })
  await store.detectAll({ maxDim: 1200 })
  expect(last()).toMatchObject({ level: 'success' })
  expect(last().message).toMatch(/features on 3 of 5 images in .*; 2 failed/)
  expect(store.detectRun).toMatchObject({ images: 3 })
  setActivePinia(createPinia())
  useProjectsStore().persistenceAvailable = false
  store = setup(5)
  detectKeypoints.mockRejectedValue(new Error('the photo cannot be read'))
  await store.detectAll({ maxDim: 1200 })
  expect(last()).toMatchObject({ level: 'error' })
  expect(last().message).toMatch(/none of 5 images got features/)
})
