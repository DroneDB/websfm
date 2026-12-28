import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watch } from 'vue'
import * as opfs from '../utils/opfs.js'
import { IMPORT_TUNING } from '../core/tuning.js'
import { photoSourceOf } from '../utils/image.js'
import {
  discardAllPersistenceFailures,
  flushPersistence,
  pendingPersistence,
  trackPersistence,
} from '../utils/persistence.js'
import { photoAt } from '../utils/photoSource.js'
import { transcodeTiff } from '../workers/computeClient.js'
import { makeThumbnail } from '../workers/thumbnailClient.js'
import { askToMove, setStorageFullHandler } from '../utils/storageFull.js'
import { memoryDirectory, storageNavigator } from './testOpfs.js'
import { useImagesStore } from './useImagesStore.js'
import { useProjectsStore } from './useProjectsStore.js'

// The thumbnail worker does not exist in Node; the ingest only queues a request.
vi.mock('../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))

vi.mock('../workers/computeClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  transcodeTiff: vi.fn(),
}))

// addImages' options for files made in the browser (Import ▸ Video's frames):
// metadata merged over EXIF, the known size, and — once stored — the record reads
// the project's copy instead of holding the encoded frame.
describe('addImages with extras and fromStorage', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('merges frame metadata, keeps the given size and reads the stored copy back', async () => {
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.projects = [{ id: 'p1', name: 'test', sceneType: 'object' }]
    projects.currentProjectId = 'p1'
    const saved = new Map()
    const originAtCopy = []
    vi.spyOn(opfs, 'saveImage').mockImplementation(async (_pid, uuid, file) => {
      originAtCopy.push(useImagesStore().images[0].datasetPath)
      saved.set(uuid, file)
    })
    vi.spyOn(opfs, 'saveImageDerived').mockResolvedValue()
    vi.spyOn(opfs, 'writeProject').mockResolvedValue()
    const storedCopy = (uuid) => new File([saved.get(uuid)], uuid, { type: 'image/jpeg' })
    vi.spyOn(opfs, 'loadImageBlob').mockImplementation(async (_pid, uuid) => storedCopy(uuid))
    let n = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++n}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const frame = new File([new Uint8Array(2000)], 'walk_00m01.500s.jpg', { type: 'image/jpeg', lastModified: 5 })
    const photo = new File([new Uint8Array(1000)], 'photo.jpg', { type: 'image/jpeg', lastModified: 5 })
    const store = useImagesStore()
    await store.addImages([frame], null, {
      extras: new Map([
        [
          frame,
          {
            meta: { videoSource: 'walk.mp4', videoTime: 1.5 },
            dims: { width: 640, height: 360 },
            thumb: new Blob(['t']),
            origin: { datasetPath: 'v/walk.jpg' },
          },
        ],
      ]),
      fromStorage: true,
    })

    const img = store.images[0]
    expect(img.meta).toMatchObject({ width: 640, height: 360, videoSource: 'walk.mp4', videoTime: 1.5 })
    expect(saved.get(img.uuid)).toBe(frame)
    // Where it came from is on the record before the copy is written.
    expect(originAtCopy).toEqual(['v/walk.jpg'])
    // The record now reads the project's copy, under the frame's name, and the
    // in-memory frame's URL is revoked so it can be freed.
    expect(opfs.loadImageBlob).toHaveBeenCalledWith('p1', img.uuid)
    expect(img.file).not.toBe(frame)
    expect(img.file.name).toBe('walk_00m01.500s.jpg')
    expect(img.url).not.toBe('blob:1')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
    expect(photoAt('blob:1')).toBe('blob:1')
    // What a worker decodes is that stored file, not a URL it would copy the bytes from.
    expect(photoSourceOf(img)).toBe(await opfs.loadImageBlob.mock.results[0].value)

    // A picked file (IS-1) is read back from its copy too, so a moved original no
    // longer matters; its URL stays registered for any job queued with it.
    await store.addImages([photo])
    const picked = store.images[1]
    const pickedUrl = vi
      .mocked(URL.createObjectURL)
      .mock.results.find((r, k) => vi.mocked(URL.createObjectURL).mock.calls[k][0] === photo)?.value
    expect(picked.file).not.toBe(photo)
    expect(picked.file.name).toBe('photo.jpg')
    expect(picked.url).not.toBe(pickedUrl)
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(pickedUrl)
    expect(picked.meta?.videoSource).toBeUndefined()
  })

  it('leaves a non-persisting session on the picked files', async () => {
    const projects = useProjectsStore()
    projects.persistenceAvailable = false
    projects.currentProjectId = null
    const load = vi.spyOn(opfs, 'loadImageBlob')
    const photo = new File([new Uint8Array(1000)], 'photo.jpg', { type: 'image/jpeg' })
    const store = useImagesStore()
    await store.addImages([photo])
    expect(store.images[0].file).toBe(photo)
    expect(photoSourceOf(store.images[0])).toBe(photo)
    expect(load).not.toHaveBeenCalled()
  })

  it('takes the size of a TIFF from its pixels where its header cannot be read', async () => {
    const projects = useProjectsStore()
    projects.persistenceAvailable = false
    projects.currentProjectId = null
    const pixels = { displayBlob: new Blob(['d']), computeBlob: new Blob(['c']), width: 900, height: 600 }
    transcodeTiff.mockResolvedValue(pixels)
    const scan = new File([new Uint8Array(10)], 'scan.tif', { type: 'image/tiff' })
    const store = useImagesStore()
    await store.addImages([scan])
    expect(store.images[0].meta).toMatchObject({ width: 900, height: 600, fileSize: 10 })
  })

  it('skips the same file again, or adds it with its own id and label when allowed', async () => {
    const projects = useProjectsStore()
    projects.persistenceAvailable = false
    projects.currentProjectId = null
    const photo = new File([new Uint8Array(1000)], 'photo.jpg', { type: 'image/jpeg' })
    const store = useImagesStore()
    await store.addImages([photo])
    await store.addImages([photo])
    expect(store.images).toHaveLength(1)
    await store.addImages([photo, photo], null, { allowDuplicates: true })
    expect(store.images.map((img) => img.name)).toEqual(['photo.jpg', 'photo (2).jpg', 'photo (3).jpg'])
    expect(new Set(store.images.map((img) => img.id)).size).toBe(3)
    expect(store.images.every((img) => img.sourceName === 'photo.jpg')).toBe(true)

    // A dataset entry is one photo, however often it is downloaded again.
    const entry = { path: 'f1/photo.jpg', hash: 'h', name: 'f1_photo.jpg' }
    for (const lastModified of [6, 7]) {
      const download = new File([new Uint8Array(10)], 'photo.jpg', { type: 'image/jpeg', lastModified })
      await store.addImages([download], null, { datasetPhotos: new Map([[download, entry]]) })
    }
    expect(store.images).toHaveLength(4)
    expect(store.images[3]).toMatchObject({
      name: 'f1_photo.jpg',
      originalName: 'photo.jpg',
      datasetPath: 'f1/photo.jpg',
      hash: 'h',
    })
  })
})

describe('addImages with many photos', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
    vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
    setStorageFullHandler(null)
    discardAllPersistenceFailures()
  })
  afterEach(() => vi.unstubAllGlobals())

  // JPEGs as far as their size goes: SOI, a 80×48 frame header and the start of a scan.
  const header = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 48, 0, 80, 1, 1, 0x11, 0, 0xff, 0xda, 0, 2])
  // `reads`: the names of the photos whose header was read, and the most read at once.
  let reads
  const photos = (n) => {
    reads = { begun: new Set(), inFlight: 0, peak: 0 }
    return Array.from({ length: n }, (_, i) => {
      const file = new File([header], `p${i}.jpg`, { lastModified: i })
      const slice = file.slice.bind(file)
      file.slice = (...range) => {
        reads.begun.add(file.name)
        const arrayBuffer = async () => {
          reads.peak = Math.max(reads.peak, ++reads.inFlight)
          await tick()
          reads.inFlight--
          return slice(...range).arrayBuffer()
        }
        return Object.assign(slice(...range), { arrayBuffer })
      }
      return file
    })
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  // A persisting project whose copies go through `save`. → the names of the copied
  // photos in the order their copies began, the most copies under way at once, and the
  // names of those stored.
  function project(save = async () => {}) {
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.projects = [{ id: 'p1', name: 'test', sceneType: 'object' }]
    projects.currentProjectId = 'p1'
    const copies = { begun: [], inFlight: 0, peak: 0, stored: [] }
    vi.spyOn(opfs, 'saveImage').mockImplementation((pid, uuid, file) =>
      trackPersistence(`saveImage:${pid}:${uuid}`, async () => {
        copies.begun.push(file.name)
        copies.peak = Math.max(copies.peak, ++copies.inFlight)
        await tick()
        try {
          await save(file)
          copies.stored.push(file.name)
        } finally {
          copies.inFlight--
        }
      }),
    )
    vi.spyOn(opfs, 'writeProject').mockResolvedValue()
    vi.spyOn(opfs, 'writeImageIndex').mockResolvedValue()
    vi.spyOn(opfs, 'loadImageBlob').mockRejectedValue(new Error('not stored'))
    return copies
  }

  // The project in a new tab, on the stored files as they are.
  function open() {
    setActivePinia(createPinia())
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    projects.projects = [{ id: 'p1', name: 'test', sceneType: 'object' }]
    projects.currentProjectId = 'p1'
    return useImagesStore()
  }
  const held = () => {
    let release
    const promise = new Promise((resolve) => (release = resolve))
    return { promise, release }
  }
  const tiff = (name) => new File([new Uint8Array(10)], name, { type: 'image/tiff' })
  const decoded = () => ({ displayBlob: new Blob(['d']), computeBlob: new Blob(['c']), width: 900, height: 600 })

  it('copies a few at a time, in order, and a failed one holds none back', async () => {
    const copies = project(async (file) => {
      if (file.name === 'p3.jpg') throw new Error('disk error')
    })
    const store = useImagesStore()
    const files = photos(100)
    // Two imports under way share the limit.
    await Promise.all([store.addImages(files.slice(0, 60)), store.addImages(files.slice(60))])
    expect(copies.peak).toBe(IMPORT_TUNING.photosInFlight)
    expect(reads.peak).toBe(IMPORT_TUNING.photosInFlight)
    expect(copies.begun).toEqual(files.map((f) => f.name))
    expect(store.images.map((img) => img.name)).toEqual(files.map((f) => f.name))
    expect(store.images.every((img) => !img.loading && img.meta?.width === 80)).toBe(true)
    expect(opfs.loadImageBlob).toHaveBeenCalledTimes(99)
  })

  it('reads and stores nothing of a photo removed while it waits', async () => {
    const copies = project()
    const store = useImagesStore()
    const done = store.addImages(photos(20))
    store.removeImage(store.images[19].id)
    await done
    expect(copies.begun).toHaveLength(19)
    expect(copies.begun).not.toContain('p19.jpg')
    expect(reads.begun.size).toBe(19)
    expect(reads.begun).not.toContain('p19.jpg')
  })

  // The project may be moved to a folder meanwhile: a save then would make its copy differ.
  it('begins no copy, read or save while the storage-full question is open', async () => {
    const copies = project()
    const derived = vi.spyOn(opfs, 'saveImageDerived').mockResolvedValue()
    const store = useImagesStore()
    // A TIFF that is copied and read before the question; its thumbnail and pixels come during it.
    const [thumb, pixels] = [held(), held()]
    makeThumbnail.mockReturnValue(thumb.promise)
    transcodeTiff.mockImplementation(async (_file, _max, { onThumbnail }) => {
      await pixels.promise
      onThumbnail(new Blob(['t']))
      return decoded()
    })
    const scan = store.addImages([tiff('scan.tif')])
    await vi.waitFor(() => expect([copies.stored, store.images[0].loading]).toEqual([['scan.tif'], false]))
    await vi.waitFor(() => expect(transcodeTiff).toHaveBeenCalled())
    await store.save()
    opfs.writeProject.mockClear()

    let answer
    setStorageFullHandler(() => new Promise((resolve) => (answer = resolve)))
    const asked = askToMove()
    const done = store.addImages(photos(3))
    thumb.release({ blob: new Blob(['t']) })
    pixels.release()
    await vi.waitFor(() => expect(store.images[0]).toMatchObject({ meta: { width: 900 }, thumb: {} }))
    for (let i = 0; i < 5; i++) await tick()
    const writes = [copies.begun.length - 1, derived.mock.calls.length, opfs.writeProject.mock.calls.length]
    const meanwhile = [reads.begun.size, ...writes]
    answer(true)
    await Promise.all([asked, done, scan])
    await flushPersistence()
    expect(meanwhile).toEqual([0, 0, 0, 0])
    expect(copies.begun).toHaveLength(4)
    expect(store.images.map((img) => img.meta?.width)).toEqual([900, 80, 80, 80])
    const { uuid } = store.images[0]
    expect(derived.mock.calls.filter((c) => c[1] === uuid).map((c) => c[2])).toEqual(
      expect.arrayContaining(['thumb', 'display', 'compute']),
    )
  })

  it('keeps no file of a TIFF removed after its decode, while its metadata waits for its turn', async () => {
    project()
    const derived = vi.spyOn(opfs, 'saveImageDerived').mockResolvedValue()
    transcodeTiff.mockResolvedValue(decoded())
    const store = useImagesStore()
    // Photos that hold every place in the queue of the reads.
    const gate = held()
    const files = photos(IMPORT_TUNING.photosInFlight)
    for (const file of files) file.slice = () => ({ arrayBuffer: () => gate.promise.then(() => header.buffer) })
    const done = store.addImages([...files, tiff('scan.tif')])
    const scan = store.images.at(-1)
    await vi.waitFor(() => expect(scan.computeUrl).toBeTruthy())
    store.removeImage(scan.id)
    gate.release()
    await done
    await flushPersistence()
    expect(derived.mock.calls.filter((c) => c[1] === scan.uuid)).toEqual([])
  })

  it('reads the metadata of a photo whose missing original arrives', async () => {
    const store = open()
    const record = { id: 'a', uuid: 'ua', name: 'a.jpg', datasetPath: 'f/a.jpg', hash: 'h', meta: null }
    await store.restoreImages([record], 'p1')
    expect(store.images[0]).toMatchObject({ sourceMissing: true, meta: null })
    expect(await store.supplyOriginal('ua', new Blob([header]))).toBe(true)
    await store.flushPendingWork()
    expect(store.images[0].meta).toMatchObject({ width: 80, height: 48 })
  })

  it('a project saved during an import, opened again, reads the photos that were not read yet', async () => {
    const store = open()
    const files = photos(3)
    // The tab dies before the header of the last two is read; all three are copied and listed.
    let end
    const gone = new Promise((resolve) => (end = resolve))
    for (const file of files.slice(1)) file.slice = () => ({ arrayBuffer: () => gone.then(() => new ArrayBuffer(0)) })
    const first = store.addImages(files)
    await vi.waitFor(async () => {
      const saved = await opfs.readProject('p1')
      expect(saved?.images.map((r) => r.meta?.width ?? null)).toEqual([80, null, null])
      for (const { uuid } of saved.images) expect((await opfs.loadImageBlob('p1', uuid)).size).toBe(header.length)
    })
    const again = open()
    await again.restoreImages((await opfs.readProject('p1')).images, 'p1')
    await again.flushPendingWork()
    expect(again.images.map((img) => img.meta?.width)).toEqual([80, 80, 80])
    await vi.waitFor(async () =>
      expect((await opfs.readProject('p1')).images.map((r) => r.meta?.width)).toEqual([80, 80, 80]),
    )
    end()
    await first
  })

  it('a save during the import waits for every photo, those not yet begun too', async () => {
    const copies = project()
    const store = useImagesStore()
    const files = photos(40)
    const done = store.addImages(files)
    // Never "nothing left to save" between two photos.
    let idle = false
    const stop = watch(pendingPersistence, (n) => (idle ||= n === 0 && copies.stored.length < 40), { flush: 'sync' })
    await flushPersistence()
    stop()
    expect(copies.stored).toEqual(files.map((f) => f.name))
    expect(copies.peak).toBe(IMPORT_TUNING.photosInFlight)
    expect(idle).toBe(false)
    await done
    expect(pendingPersistence.value).toBe(0)
  })

  it('a save during the import tells of a photo that could not be stored, once the rest is', async () => {
    const copies = project(async (file) => {
      if (file.name === 'p30.jpg') throw new Error('disk error')
    })
    const done = useImagesStore().addImages(photos(40))
    await expect(flushPersistence()).rejects.toThrow('disk error')
    expect(copies.stored).toHaveLength(39)
    await done
  })

  it('a save during the import does not wait for a photo removed before its turn', async () => {
    let release
    const gate = new Promise((resolve) => (release = resolve))
    const copies = project(() => gate)
    const store = useImagesStore()
    const done = store.addImages(photos(20))
    const saved = flushPersistence()
    await vi.waitFor(() => expect(copies.begun).toHaveLength(IMPORT_TUNING.photosInFlight))
    for (const img of store.images.slice(IMPORT_TUNING.photosInFlight)) store.removeImage(img.id)
    release()
    await saved
    expect(copies.stored).toHaveLength(IMPORT_TUNING.photosInFlight)
    await done
  })

  // Browser storage is full for the sixth photo, until the project moves.
  it.each([
    { moved: true, stored: 19 },
    { moved: false, stored: 18 },
  ])('a save waits for the storage-full question and the photos after it (moved: $moved)', async (row) => {
    let full = true
    const copies = project(async (file) => {
      if (full && file.name === 'p5.jpg')
        throw Object.assign(new Error('Storage is full'), { name: 'QuotaExceededError' })
    })
    let answer
    const handler = vi.fn(() => new Promise((resolve) => (answer = resolve)))
    setStorageFullHandler(handler)
    const store = useImagesStore()
    const done = store.addImages(photos(20))
    let settled = false
    const saved = flushPersistence().finally(() => (settled = true))
    const outcome = saved.then(
      () => 'saved',
      (err) => err.message,
    )
    // The move waits for no photo that has yet to begin: they wait for the answer.
    await vi.waitFor(() => expect(handler).toHaveBeenCalled())
    const begun = copies.begun.length
    for (let i = 0; i < 5; i++) await tick()
    expect(settled).toBe(false)
    expect(copies.begun).toHaveLength(begun)
    store.removeImage(store.images[19].id)
    if (row.moved) full = false
    answer(row.moved)
    expect(await outcome).toMatch(row.moved ? /^saved$/ : /Storage is full/)
    expect(copies.stored).toHaveLength(row.stored)
    expect(copies.begun).not.toContain('p19.jpg')
    expect(handler).toHaveBeenCalledTimes(1)
    await done
  })
})
