// The steps and edits that write a project, each ended at any moment, as the tab dies or the
// storage is full (crash.features.test.js does the same for detection and matching). Whatever
// is on disk then opens, names no file that is not there, and says of each file what is in it:
// it is the project of before the step or the one after it, or lacks what can be made again.
// The storage is in memory, and the workers are fakes.
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as opfs from '../utils/opfs.js'
import {
  discardAllPersistenceFailures,
  flushPersistence,
  persistenceFailures,
  retryPersistence,
} from '../utils/persistence.js'
import { askToMove, setStorageFullHandler } from '../utils/storageFull.js'
import * as workers from '../workers/computeClient.js'
import { PROJECT_FORMAT_VERSION } from '../core/projectFormat.js'
import { DEPTH_BIN_KEYS, encodeDepth, planeBytes } from '../core/dense/depthMapCodec.js'
import { readDepthFiles, readDepthOnly } from '../core/dense/depthFileReader.js'
import { emptyFilterTotals } from '../core/dense/mvs.js'
import { planDepthViews } from '../core/dense/depthPreflight.js'
import { render } from '../core/i18n/index.js'
import { maskKeyOf } from '../core/maskKey.js'
import { SparsePoints } from '../core/sfm/sparsePoints.js'
import { toasts } from '../composables/useToasts.js'
import { useRasterTabs } from '../composables/useRasterTabs.js'
import { useIntermediateFiles } from '../composables/useIntermediateFiles.js'
import { runProjectCheck } from '../composables/useProjectCheck.js'
import { atEveryRefusal, atEveryRefusedWrite, statesDuring } from './testCrash.js'
import { memoryDirectory, storageNavigator, treeOf } from './testOpfs.js'
import { useExternalStore } from './useExternalStore.js'
import { useImagesStore } from './useImagesStore.js'
import { useLog } from '../composables/useLog.js'
import { useMatchesStore } from './useMatchesStore.js'
import { useProjectsStore } from './useProjectsStore.js'
import { useReconstructionStore } from './useReconstructionStore.js'
import { useSensorsStore } from './useSensorsStore.js'
import { DENSE_TUNING } from '../core/tuning.js'

vi.mock('../workers/computeClient.js', async (importOriginal) => ({ ...(await importOriginal()), POOL_SIZE: 1 }))
vi.mock('../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))
vi.mock('../composables/useConfirmations.js', async (importOriginal) => ({
  ...(await importOriginal()),
  confirmDialog: vi.fn(async () => true),
  // The answer is a yes at once; what it starts is `confirmed`.
  askConfirm: vi.fn(({ onConfirm }) => (confirmed = onConfirm())),
}))
// The folders of folder projects: IndexedDB is a browser API, and part of what a tab leaves.
let handles, handleChanged, confirmed
vi.mock('../utils/handleStore.js', () => ({
  saveProjectHandle: async (id, handle) => void (handles.set(id, handle), handleChanged()),
  loadProjectHandle: async (id) => handles.get(id) ?? null,
  deleteProjectHandle: async (id) => void (handles.delete(id), handleChanged()),
  listProjectHandles: async () => [...handles],
}))

const PROJECT = 'p1'
const settled = () => flushPersistence().catch(() => {})
beforeEach(() => {
  toasts.value = []
  handles = new Map()
  handleChanged = () => {}
  discardAllPersistenceFailures()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// The project of `root` in a new tab.
async function open(root) {
  vi.stubGlobal('navigator', storageNavigator(root))
  const pinia = createPinia()
  setActivePinia(pinia)
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.projects = [{ id: PROJECT, name: 'test', sceneType: 'aerial', crs: 'local' }]
  projects.currentProjectId = PROJECT
  await useSensorsStore().restoreSensors(PROJECT)
  const images = useImagesStore()
  const saved = await opfs.readProject(PROJECT)
  if (saved) await images.restoreImages(saved.images, PROJECT)
  const recon = useReconstructionStore()
  await recon.restore({ projectId: PROJECT })
  const external = useExternalStore()
  await external.restore({ projectId: PROJECT })
  await settled()
  return { pinia, projects, images, recon, external }
}
const filesOf = async (root) =>
  Object.keys(await treeOf(root)).map((path) => path.replace(`websfm/projects/${PROJECT}/`, ''))

/**
 * `step(tab)` over the project that `prepare(tab)` leaves, ended at every change of the storage
 * and at every refused write. `contents(tab, root)` is what the project holds, and throws when
 * that does not fit together; `also(contents, before, after)`: whether it may be neither.
 * `refusable`: the step can end with an error, as its own files do not fit, which Retry does not undo.
 */
async function endsAnywhere({ prepare = async () => {}, step, contents, also = () => false, refusable = false, disk }) {
  const start = memoryDirectory('', disk)
  await prepare(await open(start), start)
  await flushPersistence()
  const reopened = async (root) => contents(await open(root), root)
  const before = await reopened(start.copy())
  const whole = start.copy()
  const states = await statesDuring(whole, async () => {
    const tab = await open(whole)
    await step(tab)
  })
  const after = await reopened(whole)
  expect(after).not.toEqual(before)
  const fits = (found, at) => {
    if (!also(found, before, after)) expect([before, after], at).toContainEqual(found)
  }
  for (const [i, state] of states.entries()) fits(await reopened(state), `change ${i + 1} of ${states.length}`)
  for (const once of [false, true])
    await atEveryRefusedWrite(
      start,
      async (root, { at, free }) => {
        discardAllPersistenceFailures()
        const tab = await open(root)
        await step(tab)
        await settled()
        const closing = root.copy()
        // There is room again, and the user presses Retry.
        free()
        await retryPersistence()
        const retried = await reopened(root)
        if (refusable) fits(retried, `${at()}, then Retry`)
        else expect(retried, `${at()}, then Retry`).toEqual(after)
        // Or the tab is closed.
        fits(await reopened(closing), at())
      },
      { once },
    )
  return { states, before, after }
}

// ── Reference rasters ──

describe('a reference raster', () => {
  const HEIGHTS = Float32Array.of(11, 12, 13, 14)
  const COLOURS = Uint8Array.from({ length: 16 }, (_, i) => 200 + i)
  const planeOf = (kind) => (kind === 'dem' ? HEIGHTS : COLOURS).slice()
  beforeEach(() => {
    vi.spyOn(workers, 'parseRasterFile').mockImplementation(async (_file, name, { forceKind }) => ({
      meta: {
        ...{ kind: forceKind, name, width: 2, height: 2, crs: null, style: null, previewDataUrl: 'data:,' },
        geoTransform: { originX: 0, originY: 2, scaleX: 1, scaleY: -1 },
      },
      plane: planeOf(forceKind),
    }))
    vi.spyOn(workers, 'prepareRasterCog').mockImplementation(async (file) => ({ file, reused: true, ms: 0 }))
  })
  // Each raster's kind, with the pixels that a sampler gets.
  async function contents({ external }) {
    const out = []
    for (const { id, name, kind } of external.rasters) {
      const source = await external.ensureRasterLoaded(id)
      const pixels = source.unsafePlane() ?? source.rgba()
      // An orthophoto without a plane of its own is drawn and read from the original.
      if (pixels || kind === 'dem') expect([name, ...pixels]).toEqual([name, ...planeOf(kind)])
      out.push([name, kind])
    }
    await flushPersistence()
    return out
  }
  const imported =
    (kind) =>
    async ({ external }) => {
      await external.importRaster(new File(['tiff'], 'a.tif'), { forceKind: kind })
      await external.importRaster(new File(['tiff'], 'b.tif'), { forceKind: 'dem' })
    }

  it.each([
    ['dem', 'ortho'],
    ['ortho', 'dem'],
  ])('that was %s and becomes %s has the pixels of what it is', async (was, becomes) => {
    const flip = ({ external }) => external.setRasterKind(external.rasters[0].id, becomes)
    const { after } = await endsAnywhere({ prepare: imported(was), step: flip, contents })
    // Its opacity is saved while the pixels are still being written.
    const write = opfs.saveExternalPlane
    await endsAnywhere({
      prepare: imported(was),
      async step(tab) {
        vi.spyOn(opfs, 'saveExternalPlane').mockImplementationOnce(async (project, name, buffer) => {
          await (await opfs.getOpfsProjectDir(project)).getDirectoryHandle('external').then(async (dir) => {
            await dir.getFileHandle(name, { create: true })
            await tab.external.setRasterOpacity(tab.external.rasters[0].id, 0.5)
          })
          return write(project, name, buffer)
        })
        await flip(tab)
      },
      contents,
    })
    expect(after).toEqual([
      ['a.tif', becomes],
      ['b.tif', 'dem'],
    ])
  })

  it('is drawn and read from its original where its own pixels are cut short', async () => {
    const root = memoryDirectory()
    await imported('ortho')(await open(root))
    await flushPersistence()
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    const tab = await open(root)
    const [{ id }] = tab.external.rasters
    await opfs.writeFileAt(dir, `${id}.bin`, new Uint8Array(3))
    expect((await tab.external.ensureRasterLoaded(id)).rgba()).toBeNull()
  })

  it.each([
    ['one of two', ({ external }) => external.importRaster(new File(['tiff'], 'b.tif'), { forceKind: 'dem' })],
    ['the last one', async () => {}],
  ])('%s is there with its files, or gone with them', async (_name, second) => {
    const files = async (tab, root) => {
      const rasters = await contents(tab)
      const sources = (await filesOf(root)).filter((path) => /\.src$/.test(path))
      return [rasters, sources.length]
    }
    const { after } = await endsAnywhere({
      async prepare(tab) {
        await tab.external.importRaster(new File(['tiff'], 'a.tif'), { forceKind: 'dem' })
        await second(tab)
      },
      step: ({ external }) => external.removeRaster(external.rasters[0].id),
      contents: files,
    })
    expect(after[1]).toBe(after[0].length)
  })

  it('keeps its files when it comes while those of another one go', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await imported('dem')(tab)
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    const list = dir.keys
    let importing
    dir.keys = async function* () {
      dir.keys = list
      const write = opfs.saveExternalSource
      await new Promise((stored) => {
        vi.spyOn(opfs, 'saveExternalSource').mockImplementationOnce((...args) => write(...args).then(stored))
        importing = tab.external.importRaster(new File(['tiff'], 'c.tif'), { forceKind: 'dem' })
      })
      yield* list()
    }
    await tab.external.removeRaster(tab.external.rasters[0].id)
    await importing
    await flushPersistence()
    expect((await filesOf(root)).filter((path) => /\.src$/.test(path))).toHaveLength(2)
  })

  it.each([
    ['damaged', '{"version":1,"ras'],
    ['empty', ''],
  ])('keeps its files, and the user hears of it, when its list is %s', async (_name, text) => {
    const root = memoryDirectory()
    await imported('dem')(await open(root))
    await flushPersistence()
    const files = (await filesOf(root)).filter((path) => /^external\/.*\.(src|bin)$/.test(path))
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    await opfs.writeFileAt(dir, 'index.json', text)
    const tab = await open(root)
    expect(toasts.value.map((toast) => toast.title.key)).toContain('toast.rasterListUnreadable')
    await tab.external.importRaster(new File(['tiff'], 'c.tif'), { forceKind: 'dem' })
    await open(root)
    await flushPersistence()
    expect(await filesOf(root)).toEqual(expect.arrayContaining(files))
    const { findings } = await runProjectCheck(PROJECT)
    expect(findings.flatMap((f) => f.paths).sort()).toEqual(files.sort())
  })

  it('can be saved by Retry where its damaged list could not be set aside at first', async () => {
    const root = memoryDirectory()
    await imported('dem')(await open(root))
    await flushPersistence()
    const files = (await filesOf(root)).filter((path) => /\.src$/.test(path))
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    await opfs.writeFileAt(dir, 'index.json', '{"version":1,"ras')
    root.disk.refuse = (name) => {
      if (name === 'index.unreadable.json') throw new DOMException('The storage is full', 'QuotaExceededError')
    }
    const tab = await open(root)
    await tab.external.importRaster(new File(['tiff'], 'c.tif'), { forceKind: 'dem' })
    await expect(flushPersistence()).rejects.toThrow()
    root.disk.refuse = null
    await retryPersistence()
    expect((await contents(await open(root))).map(([name]) => name)).toEqual(['c.tif'])
    expect(await filesOf(root)).toEqual(expect.arrayContaining([...files, 'external/index.unreadable.json']))
  })

  it('has no list yet where a tab died before it wrote the first', async () => {
    const root = memoryDirectory()
    await open(root)
    await opfs.writeFileAt(await opfs.getOpfsProjectDir(PROJECT, true), 'external/index.json', '')
    await imported('dem')(await open(root))
    await flushPersistence()
    expect(toasts.value).toEqual([])
    expect((await contents(await open(root))).length).toBe(2)
    expect(await filesOf(root)).not.toContain('external/index.unreadable.json')
  })

  const hold = async () => {
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    const index = await dir.getFileHandle('index.json')
    return vi.spyOn(index, 'getFile').mockRejectedValue(new DOMException('held', 'NotReadableError'))
  }

  it.each([
    ['', false],
    [' and was looked at before that', true],
  ])('comes back with its list once that can be read%s, beside one added meanwhile', async (_name, looked) => {
    const root = memoryDirectory()
    await imported('dem')(await open(root))
    await flushPersistence()
    const held = await hold()
    const tab = await open(root)
    expect(toasts.value.map((toast) => toast.title.key)).toContain('toast.rasterListUnreadable')
    const { id } = await tab.external.importRaster(new File(['tiff'], 'c.tif'), { forceKind: 'dem' })
    await expect(flushPersistence()).rejects.toThrow()
    held.mockRestore()
    if (looked) expect(await tab.external.isStored(id, 4)).toBe(false)
    await retryPersistence()
    expect((await contents(await open(root))).map(([name]) => name)).toEqual(['a.tif', 'b.tif', 'c.tif'])
    expect((await filesOf(root)).filter((path) => /\.src$/.test(path))).toHaveLength(3)
  })

  it('comes back in its own project only, where another one opens as its list is read again', async () => {
    const root = memoryDirectory()
    await imported('dem')(await open(root))
    await flushPersistence()
    const held = await hold()
    const tab = await open(root)
    await tab.external.importRaster(new File(['tiff'], 'c.tif'), { forceKind: 'dem' })
    await settled()
    held.mockRestore()
    const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('external')
    const index = await dir.getFileHandle('index.json')
    const read = index.getFile
    index.getFile = () => {
      tab.projects.currentProjectId = 'p2'
      tab.external.clear()
      return read()
    }
    await retryPersistence()
    index.getFile = read
    expect(tab.external.rasters).toEqual([])
    expect((await contents(await open(root))).map(([name]) => name)).toEqual(['a.tif', 'b.tif', 'c.tif'])
  })

  it('stays removed though its list was held when somebody looked at it', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await imported('dem')(tab)
    const [{ id }] = tab.external.rasters
    const held = await hold()
    expect(await tab.external.isStored(id, 4)).toBe(false)
    held.mockRestore()
    await tab.external.removeRaster(id)
    expect((await contents(await open(root))).map(([name]) => name)).toEqual(['b.tif'])
  })

  it('reads its original from the project, not from the file that it was made from', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    const given = await opfs.writeFileAt(root, 'given.tif', 'tiff').then(() => root.getFileHandle('given.tif'))
    const { id } = await tab.external.importRaster(await given.getFile(), { forceKind: 'dem' })
    await tab.external.flushPendingWork()
    await root.removeEntry('given.tif')
    expect(await (await tab.external.displayFile(id)).text()).toBe('tiff')
    expect(await (await tab.external.originalFile(id)).text()).toBe('tiff')
  })

  // One of the two always has the original, whatever becomes of the other.
  describe('and a photo take the place of each other', () => {
    const tabs = Object.fromEntries(
      ['openProductTab', 'openRasterTabRaw', 'closeTab', 'closeTabForRaster', 'closeTabForImage', 'setTabTitle'].map(
        (name) => [name, () => {}],
      ),
    )
    const converter = ({ external }) =>
      useRasterTabs({
        tabs: { activeTab: ref(null), ...tabs },
        openRasterImport: (file) => external.importRaster(file, { forceKind: 'dem' }),
      })
    const originals = async ({ images, external }) => {
      const out = []
      for (const img of images.images) {
        const blob = await opfs.loadImageBlob(PROJECT, img.uuid).catch(() => null)
        if (blob) out.push(['photo', await blob.text()])
      }
      for (const { id } of external.rasters) {
        const blob = await opfs.loadExternalSource(PROJECT, id)
        if (blob) out.push(['raster', await blob.text()])
      }
      expect(out.map(([, text]) => text)).toContain('scan')
      return out
    }
    const both = (found) => found.length === 2

    it('from a photo to a raster', async () => {
      const { after } = await endsAnywhere({
        prepare: ({ images }) => images.addImages([new File(['scan'], 'scan.jpg', { type: 'image/jpeg' })]),
        async step(tab) {
          await converter(tab).convertImageToRaster(tab.images.images[0].id)
          await confirmed
        },
        contents: originals,
        also: both,
        refusable: true,
      })
      expect(after).toEqual([['raster', 'scan']])
    })

    it('from a raster to a photo', async () => {
      const { after } = await endsAnywhere({
        prepare: ({ external }) => external.importRaster(new File(['scan'], 'scan.jpg'), { forceKind: 'dem' }),
        step: (tab) => converter(tab).onRasterImportAsImage({ id: tab.external.rasters[0].id }),
        contents: originals,
        also: both,
        refusable: true,
      })
      expect(after).toEqual([['photo', 'scan']])
    })
  })
})

// ── Photos ──

async function withPhotos({ images }) {
  const dims = { width: 100, height: 100 }
  const files = ['a', 'b'].map((name) => new File([`${name} pixels`], `${name}.jpg`, { type: 'image/jpeg' }))
  await images.addImages(files, null, { extras: new Map(files.map((file) => [file, { dims }])) })
  const entries = images.images.map(({ uuid }) => ({
    ...{ uuid, keypoints: [{ x: 1, y: 2 }], descriptors: new Uint8Array(128) },
  }))
  await images.importFeatures(entries)
  for (const img of images.images) await images.updateMask(img.id, new Blob(['mask']))
}

it('a removed photo is there with its files, or gone', async () => {
  await endsAnywhere({
    prepare: withPhotos,
    step: async ({ images }) => images.removeImage(images.images[0].id),
    async contents({ images }) {
      const out = []
      for (const img of images.images) {
        const original = await (await opfs.loadImageBlob(PROJECT, img.uuid)).text()
        const mask = img.mask && (await (await opfs.loadMaskFile(PROJECT, img.uuid)).text())
        out.push([img.name, original, img.kpStatus, (await images.readKeypoints(img))?.length, mask])
      }
      return out
    },
    // On a full storage its features make room for the list, and it is there without them.
    also: ([a, ...rest], [was, ...others]) =>
      JSON.stringify([...a.slice(0, 2), a[4], rest]) === JSON.stringify([...was.slice(0, 2), was[4], others]) &&
      a[2] === 'error',
  })
})

// As Import ▸ Project into this project brings a photo that was here before.
async function importedAgain({ images }, uuid) {
  const file = new File(['a pixels'], 'a.jpg', { type: 'image/jpeg' })
  const adding = images.addImages([file], null, { extras: new Map([[file, { uuid }]]) })
  await adding
  await images.importFeatures([{ uuid, keypoints: [{ x: 1, y: 2 }], descriptors: new Uint8Array(128) }])
  await images.updateMask(images.images.find((img) => img.uuid === uuid).id, new Blob(['mask']))
}

it.each([
  ['after its removal could not be saved', true],
  ['while its removal is being saved', false],
])('a photo imported again %s keeps its files', async (_name, refused) => {
  const root = memoryDirectory()
  const tab = await open(root)
  await withPhotos(tab)
  await flushPersistence()
  const { id, uuid } = tab.images.images[0]
  if (refused)
    root.disk.refuse = () => {
      throw new DOMException('The storage is full', 'QuotaExceededError')
    }
  tab.images.removeImage(id)
  if (refused) await settled()
  root.disk.refuse = null
  await importedAgain(tab, uuid)
  await settled()
  expect(persistenceFailures.value.filter((f) => f.key.startsWith('dropFeatures:'))).toEqual([])
  await retryPersistence()
  const next = await open(root)
  const img = next.images.images.find((im) => im.uuid === uuid)
  expect([await (await opfs.loadImageBlob(PROJECT, uuid)).text(), img.kpStatus]).toEqual(['a pixels', 'done'])
  expect((await next.images.readKeypoints(img)).length).toBe(1)
  expect(await opfs.loadMaskFile(PROJECT, uuid)).not.toBeNull()
})

// ── Depth maps, clouds and products ──

const SIZE = 2
const cameras = () =>
  new Map(
    ['a', 'b'].map((uuid, x) => [
      uuid,
      {
        R: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        t: [x, 0, 0],
        K: { fx: 1, fy: 1, cx: 1, cy: 1 },
      },
    ]),
  )
const maps = ['a', 'b'].map((uuid) => ({ uuid, width: SIZE, height: SIZE, ...cameras().get(uuid), hasNormals: false }))
const depthIndex = (version) => ({ version: 3, sparseCloudId: 's', sparseCreatedAt: 1, settings: { version }, maps })
const planes = (version) =>
  Object.fromEntries(DEPTH_BIN_KEYS.map((k) => [k, new Uint8Array(planeBytes(SIZE, SIZE)[k]).fill(version)]))

async function solved({ images, recon }, { keepPhotos = false } = {}) {
  if (!keepPhotos)
    images.images = ['a', 'b'].map((uuid) => ({
      ...{ id: uuid, uuid, name: `${uuid}.jpg`, url: `blob:${uuid}`, kpStatus: null },
      meta: { width: SIZE, height: SIZE },
    }))
  await images.save()
  for (const uuid of ['a', 'b']) await opfs.saveImage(PROJECT, uuid, new Blob([uuid]))
  const points = SparsePoints.fromRecords([
    {
      x: 0,
      y: 0,
      z: 5,
      views: [
        ['a', 0],
        ['b', 0],
      ],
    },
  ])
  recon.clouds = [{ id: 's', kind: 'sparse', name: 'Sparse', createdAt: 1, cameras: cameras(), points }]
  recon.mainSparseId = 's'
  recon.renameCloud('s', 'Model')
  await flushPersistence()
  for (const uuid of ['a', 'b']) await opfs.saveDepthPlane(PROJECT, uuid, planes(1))
  await opfs.commitDepthIndex(PROJECT, depthIndex(1))
  recon.depthMapsMeta = maps
}
// The maps that the project says it has: their files are there, all of one run.
async function depthContents({ recon }) {
  const found = recon.depthMapCount ? await opfs.loadDepthFiles(PROJECT, recon.depthMapsMeta) : []
  const runs = new Set()
  for (const m of found)
    for (const key of DEPTH_BIN_KEYS) for (const v of new Uint8Array(await m.files[key].arrayBuffer())) runs.add(v)
  return [found.length, ...runs]
}

it('depth maps saved at once are of one run, or none', async () => {
  const run = (version) =>
    opfs.saveDepthPlanes(
      PROJECT,
      depthIndex(version),
      ['a', 'b'].map((uuid) => ({ uuid, buffers: planes(version) })),
    )
  await endsAnywhere({
    prepare: solved,
    step: () => run(2).catch(() => {}),
    contents: depthContents,
    also: ([n]) => n === 0,
  })
})

it('photos removed at once all leave the index of the depth maps', async () => {
  const root = memoryDirectory()
  const tab = await open(root)
  await solved(tab)
  for (const { id } of [...tab.images.images]) tab.images.removeImage(id)
  await flushPersistence()
  expect((await opfs.loadDepthIndex(PROJECT)).maps).toEqual([])
})

it.each([
  ['saved', () => opfs.commitDepthIndex(PROJECT, depthIndex(2)), 2],
  ['saved at once', () => opfs.saveDepthPlanes(PROJECT, depthIndex(2), []), 2],
  ['begun', () => opfs.beginDepthPlanes(PROJECT), undefined],
  ['deleted', () => opfs.deleteDepthPlanes(PROJECT), undefined],
])('depth maps %s while a photo is removed are what the last of the two leaves', async (_name, change, version) => {
  await solved(await open(memoryDirectory()))
  const dir = await (await opfs.getOpfsProjectDir(PROJECT)).getDirectoryHandle('depthmaps')
  const index = await dir.getFileHandle('index.json')
  const read = index.getFile
  let changed
  // It starts between the removal's look at the index and its write.
  index.getFile = () => {
    changed ??= change()
    return read()
  }
  await opfs.forgetDepthMap(PROJECT, 'a')
  await changed
  expect((await opfs.loadDepthIndex(PROJECT))?.settings.version).toBe(version)
})

it('a depth map whose photo went as the storage was full is no map of the project', async () => {
  const root = memoryDirectory()
  const tab = await open(root)
  await solved(tab)
  root.disk.refuse = (name) => {
    if (name === 'index.json') throw new DOMException('The storage is full', 'QuotaExceededError')
  }
  tab.images.removeImage(tab.images.images[0].id)
  await settled()
  root.disk.refuse = null
  expect((await depthContents(await open(root)))[0]).toBe(1)
})

// The Full method: a first pass, the geometric pass, which reads the first pass of each map and
// of its sources, and the filter, which reads every map. The workers' maps are made of what
// they read, so a map that is made again from a wrong plane has other bytes.
describe('a depth run', () => {
  const uuids = ['a', 'b', 'c', 'd']
  const sourcesOf = { a: ['b'], b: ['a', 'c'], c: ['b', 'd'], d: ['c'] }
  // Not the order of the photos: a plane is then freed by another map than the one before it.
  const turns = [2, 0, 1, 3]
  const settings = { method: 'full', useGpu: false, maxDim: SIZE, keepMaps: false, _journalMs: 0 }
  let stopBefore, acked

  async function mapOf(uuid, geomFrom) {
    const x = uuids.indexOf(uuid)
    const camera = { R: cameras().get('a').R, t: [x, 0, 0], K: cameras().get('a').K }
    const map = { uuid, width: 2, height: 1, ...camera, sources: sourcesOf[uuid], rgb: new Uint8Array(6).fill(x) }
    if (!geomFrom) {
      const depth = Float32Array.of(x + 1, x + 2)
      return { ...map, depth, cost: Float32Array.of(0.1, 0.2), normals: Int16Array.of(x, x, x, x) }
    }
    const own = await readDepthFiles(geomFrom.get(uuid))
    let near = 0
    for (const source of sourcesOf[uuid].filter((of) => geomFrom.has(of)))
      near += (await readDepthOnly(geomFrom.get(source))).depth[0]
    return {
      ...map,
      depth: own.depth.map((d) => d + near / 10),
      cost: own.cost.map((c) => c + 0.05),
      normals: own.normals.map((n) => n + 100),
    }
  }

  beforeEach(() => {
    stopBefore = () => false
    vi.spyOn(workers, 'depthBackend').mockResolvedValue({ gpu: false })
    vi.spyOn(workers, 'depthAck').mockImplementation(async () => acked())
    vi.spyOn(workers, 'computeDepthMaps').mockImplementation(async (input, { onEvent }) => {
      const geomFrom = input.geomFrom && new Map(input.geomFrom.map((e) => [e.uuid, e]))
      const wanted = new Set(input.refs ?? input.images.keys())
      for (const i of turns.filter((i) => wanted.has(i))) {
        const { uuid } = input.images[i]
        if (stopBefore(geomFrom ? 'geometric' : 'first', uuid))
          throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
        const map = await mapOf(uuid, geomFrom)
        await new Promise((resolve) => {
          acked = resolve
          onEvent('map', [map])
        })
      }
      return { maps: [], summary: { nMaps: wanted.size, gpuFallbacks: 0 }, loopShare: 0 }
    })
    // As the worker's filter: every map at once, or (where only some are judged) a first call
    // that judges and a second one that applies what it said.
    vi.spyOn(workers, 'filterDepthMaps').mockImplementation(async ({ maps: entries, refs, apply }, { onEvent }) => {
      if (stopBefore('filter', 'the start')) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
      const depthOf = async (i) => (await readDepthOnly(entries[i])).depth
      const rewrite = async (i, shift) => {
        const depth = encodeDepth((await depthOf(i)).map((d) => d + shift))
        onEvent('filtered', [{ uuid: entries[i].uuid, depth, coverage: {} }])
      }
      if (apply) {
        for (const [k, i] of apply.refs.entries()) await rewrite(i, apply.masks[k][0])
        return {}
      }
      let shift = 0
      for (const i of entries.keys()) shift += (await depthOf(i))[0] / 100
      const stats = entries.map(() => ({ considered: 1, keptPct: 100 }))
      if (refs) return { stats, masks: refs.map(() => Float32Array.of(shift)), totals: emptyFilterTotals() }
      for (const i of entries.keys()) await rewrite(i, shift)
      return { stats, ms: 0 }
    })
    // As the worker's fill: a call that finds, one that judges and one that writes the cost and
    // normals of each map, made of its depths alone, so that a fill made again writes the same.
    vi.spyOn(workers, 'fillDepthMaps').mockImplementation(async ({ maps: entries, refs, found, judged }, hooks) => {
      if (judged) {
        for (const i of refs) {
          const { uuid, files } = entries[i]
          if (stopBefore('fill', uuid)) throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
          const depth = await files.depth.arrayBuffer()
          const value = Math.round((await readDepthOnly(entries[i])).depth[0] * 10)
          const marks = { cost: new Uint8Array(2).fill(value), nrm: new Uint8Array(6).fill(value + 1) }
          hooks.onEvent('filled', [{ uuid, depth, ...marks, coverage: {} }])
        }
        return { written: refs.length }
      }
      const fills = () => [{ pixels: new Int32Array(1), depths: new Float32Array(1) }]
      if (found) return { judged: refs.map((index) => ({ index, fills: fills(), dropped: 0 })) }
      return { found: refs.map((index) => ({ index, fills: fills(), refused: {}, filled: 0 })) }
    })
  })

  async function prepare({ images, recon }) {
    images.images = uuids.map((uuid) => ({
      ...{ id: uuid, uuid, name: `${uuid}.jpg`, url: `blob:${uuid}`, kpStatus: null },
      meta: { width: SIZE, height: SIZE },
    }))
    images.whenComputeReady = async () => {}
    await images.save()
    for (const uuid of uuids) await opfs.saveImage(PROJECT, uuid, new Blob([uuid]))
    const views = uuids.map((uuid) => [uuid, 0])
    const points = SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views }])
    const posed = new Map(uuids.map((uuid, x) => [uuid, { ...cameras().get('a'), t: [x, 0, 0] }]))
    recon.clouds = [{ id: 's', kind: 'sparse', name: 'Sparse', createdAt: 1, cameras: posed, points }]
    recon.mainSparseId = 's'
    recon.renameCloud('s', 'Model')
    await flushPersistence()
  }
  // A new run, or the one that `resume` continues, with its settings as the app takes them.
  const run = ({ images, recon }, { resume = null, keepMaps = false } = {}) => {
    images.whenComputeReady = async () => {}
    const asked = resume ? { ...resume.settings, useGpu: false } : { ...settings, keepMaps }
    return recon.computeDepthMaps(asked, null, { resume })
  }
  // The automatic detail: High where the time of its maps says so, else Medium. The project
  // keeps it, so a run continued after a reload and every later run use the same.
  const quick = { done: true, failed: null, ms: 1000, units: 1e12, whole: true, samples: [] }
  // A run with the automatic detail in a tab that opened the project as the app does.
  const { maxDim: _size, ...unsized } = settings // a size set by hand takes the detail's place
  const automatic = { ...unsized, quality: 'auto' }
  const inNewTab = async (root) => {
    const tab = await open(root)
    await tab.projects.switchProject(PROJECT)
    tab.projects.endSwitch()
    tab.images.whenComputeReady = async () => {}
    return tab
  }
  const noSpeed = { done: false, failed: 'no speed', ms: 0, units: 0, samples: [] }
  it.each([
    ['High on a quick computer', quick, noSpeed, 'high'],
    ['Medium with no estimate', noSpeed, quick, 'medium'],
  ])('a run takes %s, and the project keeps it', async (_, timing, later, detail) => {
    const measure = vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue(timing)
    const root = memoryDirectory()
    await prepare(await open(root))
    stopBefore = (pass) => pass === 'geometric'
    await (await inNewTab(root)).recon.computeDepthMaps(automatic)
    await settled()
    expect((await opfs.readProject(PROJECT)).depthDetail.detail).toBe(detail)
    const [journal] = await opfs.loadRunJournals(PROJECT)
    expect(journal.settings.quality).toBe(detail)

    stopBefore = () => false
    // A choice made again would now be the other one.
    measure.mockResolvedValue(later)
    const continued = await inNewTab(root)
    await continued.recon.computeDepthMaps({ ...journal.settings, useGpu: false }, null, { resume: journal })
    await (await inNewTab(root)).recon.computeDepthMaps(automatic)
    await settled()
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe(detail)
    expect((await opfs.readProject(PROJECT)).depthDetail.detail).toBe(detail)
  })

  it.each([
    ['left to WebSfM', 'auto', 'medium', 'medium'],
    ['picked by hand', 'high', 'high', undefined],
  ])('a stopped run that cannot continue starts again with its detail %s', async (_, quality, detail, kept) => {
    const measure = vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue(quick)
    const root = memoryDirectory()
    await prepare(await open(root))
    const tab = await inNewTab(root)
    const last = tab.images.images.at(-1)
    tab.images.setImagesEnabled([last.id], false)
    stopBefore = (pass) => pass === 'geometric'
    await tab.recon.computeDepthMaps({ ...automatic, quality })
    await settled()
    const [journal] = await opfs.loadRunJournals(PROJECT)
    expect([journal.settings.quality, journal.auto]).toEqual(['high', quality === 'auto' || undefined])

    // One photo more, which a choice made now does not take at High.
    stopBefore = () => false
    measure.mockResolvedValue(noSpeed)
    tab.images.setImagesEnabled([last.id], true)
    await tab.recon.computeDepthMaps({ ...journal.settings, useGpu: false }, null, { resume: journal })
    await settled()
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe(detail)
    expect((await opfs.readProject(PROJECT)).depthDetail?.detail).toBe(kept)
  })

  // The choice for three photos, then all four, or the three again after one run at Low.
  it.each([
    ['with another photo it is made again, and its maps are asked about', true, 'medium', 'noEstimate', 3],
    ['on the same photos it stays', false, 'high', 'kept', 0],
  ])('an automatic choice: %s', async (_, more, detail, reason, replaced) => {
    const measure = vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue(quick)
    vi.spyOn(workers, 'planDepthViews').mockImplementation(async (input) => planDepthViews(input))
    const root = memoryDirectory()
    await prepare(await open(root))
    const tab = await inNewTab(root)
    const last = tab.images.images.at(-1)
    tab.images.setImagesEnabled([last.id], false)
    await tab.recon.computeDepthMaps(automatic)
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe('high')

    measure.mockResolvedValue(noSpeed)
    if (more) tab.images.setImagesEnabled([last.id], true)
    // The speed that the run left is no longer known, as after an update.
    vi.stubGlobal('localStorage', undefined)
    const preview = await tab.recon.previewDepthDetail({ ...automatic, useGpu: false })
    expect(preview).toMatchObject({ detail, reason })
    const confirmStart = vi.fn(async () => true)
    const asked = { ...automatic, keepMaps: true }
    if (more) {
      // With nobody to ask, the log says it.
      const { recon } = await inNewTab(root.copy())
      await recon.computeDepthMaps(asked)
      const warned = useLog().entries.value.filter((e) => e.level === 'warn' && /saved depth maps have/.test(e.message))
      expect(warned.map((e) => /The \d+/.exec(e.message)[0])).toEqual(['The 3'])
      vi.stubGlobal('navigator', storageNavigator(root))
      setActivePinia(tab.pinia)
    }
    await tab.recon.computeDepthMaps(asked, null, { confirmStart, shownDetail: detail })
    const told = confirmStart.mock.calls.map(([notice]) => render(notice.message)).join()
    if (replaced) expect(told).toContain(`The ${replaced} saved depth maps have another detail`)
    else expect(told).not.toContain('another detail')
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe(detail)
  })

  it('a detail picked by hand counts for its run alone', async () => {
    vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue(quick)
    const root = memoryDirectory()
    await prepare(await open(root))
    const tab = await inNewTab(root)
    for (const quality of ['low', 'high']) await tab.recon.computeDepthMaps({ ...automatic, quality })
    expect((await opfs.readProject(PROJECT)).depthDetail).toBeUndefined()
    expect(tab.recon.keptDepthDetail()).toBeNull()
    // Automatic takes the same, and so has nothing to compute: its choice is kept all the same.
    expect(await tab.recon.computeDepthMaps({ ...automatic, keepMaps: true })).toMatchObject({ unchanged: true })
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe('high')
    await tab.recon.computeDepthMaps({ ...automatic, quality: 'low' })
    expect(tab.recon.keptDepthDetail()).toBe('high')
  })

  it.each([
    ['nothing', null, 'medium'],
    ['the other detail', 'medium', 'medium'],
    ['the detail it takes', 'high', 'high'],
  ])('asks before the start where the dialog showed %s, and takes the answer', async (_, shownDetail, made) => {
    vi.spyOn(workers, 'measureDepthMaps').mockResolvedValue(quick)
    const confirmStart = vi.fn(async (notice) => notice.other ?? true)
    const root = memoryDirectory()
    await prepare(await open(root))
    await (await inNewTab(root)).recon.computeDepthMaps(automatic, null, { confirmStart, shownDetail })
    await settled()
    const asked = confirmStart.mock.calls.map(([notice]) => notice).filter((notice) => notice.detail)
    expect(asked).toMatchObject(made === 'high' ? [] : [{ detail: 'high', other: 'medium' }])
    expect((await opfs.loadDepthIndex(PROJECT)).settings.quality).toBe(made)
    expect((await opfs.readProject(PROJECT)).depthDetail.detail).toBe(made)
  })

  // A project as `prepare` leaves it, the maps of an uninterrupted run, and a copy to run in.
  async function uninterrupted() {
    const whole = memoryDirectory()
    await prepare(await open(whole))
    const root = whole.copy()
    await run(await open(whole))
    return { root, after: await contents(await open(whole), whole) }
  }
  const noRoom = () => {
    throw new DOMException('The storage is full', 'QuotaExceededError')
  }
  // The maps of the project, once a run that was stopped is continued as the app offers it.
  async function contents(tab, root) {
    const [journal] = await opfs.loadRunJournals(PROJECT)
    useLog().clear()
    if (journal) await run(tab, { resume: journal })
    const said = useLog()
      .entries.value.map((e) => e.message)
      .filter((m) => /cannot continue|failed/.test(m))
    expect(said).toEqual([])
    if (!tab.recon.depthMapCount) return []
    const found = await opfs.loadDepthFiles(PROJECT, tab.recon.depthMapsMeta)
    expect((await filesOf(root)).filter((path) => /\.[gf]\.\w+\.bin$/.test(path))).toEqual([])
    return Promise.all(
      found.map(async (m) => [
        m.uuid,
        ...(await Promise.all(DEPTH_BIN_KEYS.map(async (k) => new Uint8Array(await m.files[k].arrayBuffer()).join()))),
      ]),
    )
  }

  it.each([
    ['', {}],
    [' in a browser that cannot move a file', { moves: false }],
  ])(
    'that stops at any moment ends with the same maps%s',
    async (_name, disk) => {
      await endsAnywhere({ prepare, step: run, contents, refusable: true, disk })
    },
    60_000,
  )

  it('that keeps maps and stops at any moment ends with the same maps', async () => {
    const { before, after } = await endsAnywhere({
      async prepare(tab) {
        await prepare(tab)
        await run(tab)
        // The mask of d changes: its map and c's, which reads it, are made again.
        await tab.images.updateMask('d', new Blob(['mask']))
        await flushPersistence()
      },
      step: (tab) => run(tab, { keepMaps: true }),
      contents,
      // The maps that it keeps are listed from its start, alone until it ends.
      also: (found, was) => JSON.stringify(found) === JSON.stringify(was.slice(0, 2)),
      refusable: true,
    })
    expect(after.slice(0, 2)).toEqual(before.slice(0, 2))
    expect(after[2]).not.toEqual(before[2])
  }, 60_000)

  it('whose worker crashes while the journal finds no room is continued later with the same maps', async () => {
    const { root, after } = await uninterrupted()
    let crashed = false
    stopBefore = (pass, map) => {
      if (pass !== 'geometric') return false
      // The journal finds no room from the second map on, and the worker crashes at the last.
      if (map === 'a') root.disk.refuse = (name) => name === 'depth.json' && noRoom()
      if (map !== 'd' || crashed) return false
      crashed = true
      throw Object.assign(new Error('unreachable'), { workerCrashed: true })
    }
    await run(await open(root))
    await settled()
    // The tab dies.
    stopBefore = () => false
    root.disk.refuse = null
    discardAllPersistenceFailures()
    expect(await contents(await open(root), root)).toEqual(after)
  })

  it('goes on where one of its phases ends while the question about a full storage is open', async () => {
    const { root, after } = await uninterrupted()
    let answer,
      asked = 0
    setStorageFullHandler(() => (asked++ ? Promise.resolve(true) : new Promise((resolve) => (answer = resolve))))
    const save = opfs.saveRunJournal
    let opened = false
    vi.spyOn(opfs, 'saveRunJournal').mockImplementation((id, journal) => {
      if (journal.phase !== 'promote' || opened) return save(id, journal)
      // Another write found no room just before, and the journal finds none either.
      opened = true
      void askToMove()
      root.disk.refuse = (name) => name === 'depth.json' && noRoom()
      const written = save(id, journal)
      written.catch(() => {
        root.disk.refuse = null
        answer(true)
      })
      return written
    })
    const tab = await open(root)
    await run(tab)
    setStorageFullHandler(null)
    expect([opened, tab.recon.reconStatus]).toEqual([true, 'done'])
    expect(await contents(await open(root), root)).toEqual(after)
  })

  it('never holds two sets of the maps on disk', async () => {
    const root = memoryDirectory()
    await prepare(await open(root))
    const states = await statesDuring(root, async () => run(await open(root)))
    const staged = []
    for (const state of states) staged.push((await filesOf(state)).filter((path) => /\.g\.\w+\.bin$/.test(path)).length)
    // A second set would be the depth, cost and normals of every map.
    expect(Math.max(...staged)).toBeGreaterThan(0)
    expect(Math.max(...staged)).toBeLessThanOrEqual(uuids.length + 2)
  })

  // With a limit of 2 for these maps, whose journal is written after each.
  async function withStagedLimit(run) {
    const { stagedMapsAtLeast } = DENSE_TUNING
    DENSE_TUNING.stagedMapsAtLeast = 1
    try {
      await run()
    } finally {
      DENSE_TUNING.stagedMapsAtLeast = stagedMapsAtLeast
    }
  }

  it('computes no further map of the second pass while too many wait to be put in place', async () => {
    const { root, after } = await uninterrupted()
    let letGo
    const held = new Promise((resolve) => (letGo = resolve))
    const promote = opfs.promoteStagedDepthPlanes
    vi.spyOn(opfs, 'promoteStagedDepthPlanes').mockImplementation(async (...args) => {
      await held
      return promote(...args)
    })
    const sent = []
    stopBefore = (pass, map) => {
      if (pass === 'geometric') sent.push(map)
      return false
    }
    await withStagedLimit(async () => {
      const running = run(await open(root))
      try {
        // Two maps are acknowledged, the third waits: nothing follows until the first is in
        // place.
        await vi.waitFor(() => expect(sent).toHaveLength(3))
        await settled()
        expect(sent).toHaveLength(3)
      } finally {
        letGo()
        await running
      }
    })
    expect(sent).toHaveLength(uuids.length)
    expect(await contents(await open(root), root)).toEqual(after)
  })

  it('does not wait for a journal that finds no room', async () => {
    const root = memoryDirectory()
    await prepare(await open(root))
    const sent = []
    stopBefore = (pass, map) => {
      if (pass !== 'geometric') return false
      sent.push(map)
      root.disk.refuse = (name) => name === 'depth.json' && noRoom()
      return false
    }
    await withStagedLimit(async () => run(await open(root)))
    expect(sent).toHaveLength(uuids.length)
    root.disk.refuse = null
    discardAllPersistenceFailures()
  })

  it('stops the second pass at the first map that cannot be saved', async () => {
    const root = memoryDirectory()
    await prepare(await open(root))
    vi.spyOn(opfs, 'saveStagedDepthPlane').mockRejectedValue(new Error('the disk broke'))
    // As the worker does: no further map once its job is cancelled.
    const cancel = vi.spyOn(workers, 'cancelRun')
    const sent = []
    stopBefore = (pass, map) => {
      if (pass !== 'geometric') return false
      if (cancel.mock.calls.length) return true
      sent.push(map)
      return false
    }
    const tab = await open(root)
    useLog().clear()
    await run(tab)
    expect([sent.length, tab.recon.reconStatus]).toEqual([1, 'error'])
    expect(useLog().entries.value.map((e) => e.message)).toContain('Depth maps failed: the disk broke')
  })

  it.each([
    ...uuids.flatMap((uuid) => [
      ['first', uuid],
      ['geometric', uuid],
    ]),
    ['filter', 'the start'],
    ...uuids.map((uuid) => ['fill', uuid]),
  ])('cancelled in the %s pass at %s and continued ends with the same maps', async (pass, uuid) => {
    const { root, after } = await uninterrupted()
    stopBefore = (at, map) => at === pass && map === uuid
    await run(await open(root))
    await settled()
    stopBefore = () => false
    const computed = workers.computeDepthMaps.mock.calls.length
    expect(await opfs.loadRunJournals(PROJECT)).toHaveLength(1)
    expect(await contents(await open(root), root)).toEqual(after)
    // Each map that was saved stays: the passes that are left are all that runs.
    expect(workers.computeDepthMaps.mock.calls.length - computed).toBe(
      { first: 2, geometric: 1, filter: 0, fill: 0 }[pass],
    )
  })
})

describe('a dense cloud with its octree', () => {
  let made
  const cloudOf = (n) => ({ count: 2, pos: Float32Array.of(n, n, n, n + 1, n, n), col: new Uint8Array(6).fill(n) })
  const octree = async ({ cloud, dir, name }) => {
    const names = { dataFile: `${name}.lod`, hierarchyFile: `${name}.hier` }
    await opfs.writeFileAt(dir, names.dataFile, String(cloud?.pos[0]))
    await opfs.writeFileAt(dir, names.hierarchyFile, `nodes of ${name}`)
    return { ...names, points: 2, layout: { colour: true } }
  }
  beforeEach(() => {
    made = 0
    vi.spyOn(workers, 'densify').mockImplementation(async () => ({ cloud: cloudOf(++made), summary: { made } }))
    vi.spyOn(workers, 'buildLod').mockImplementation(octree)
  })
  // The clouds in the order of the list, each with an octree that is there or none; a cloud
  // kept in its octree has its points there alone.
  async function contents({ recon }, root) {
    const files = await filesOf(root)
    const out = []
    for (const c of recon.clouds.filter((c) => c.kind === 'dense')) {
      const lod = c.lod ? [c.lod.dataFile, c.lod.hierarchyFile].map((name) => files.includes(`lod/${name}`)) : null
      if (lod) expect([c.name, ...lod]).toEqual([c.name, true, true])
      const kept = async () => Number(await (await opfs.loadLodFile(PROJECT, c.lod.dataFile)).text())
      out.push([c.name, c.pos ? c.pos[0] : c.keptInOctree ? await kept() : 'streamed', !!lod])
    }
    return out
  }
  const built = async ({ recon }) => {
    await recon.densify({ replaceMain: true })
    const dense = recon.clouds.find((c) => c.kind === 'dense')
    await recon.buildCloudLod(dense.id)
  }

  it('is the old one or the new one, with or without an octree', async () => {
    await endsAnywhere({
      async prepare(tab) {
        await solved(tab)
        await built(tab)
      },
      step: async (tab) => {
        made = 1
        await built(tab)
      },
      contents,
      also: ([cloud, more]) => !more && cloud[1] === 2 && !cloud[2],
      // A large cloud without one gets it in the background, at the next open too.
      refusable: true,
    })
  })

  it('keeps the octree of a streamed cloud as long as the project on disk has the cloud', async () => {
    const add = ({ recon }, name) => recon.importStreamedCloud(new File(['las'], name))
    await endsAnywhere({
      async prepare(tab) {
        await solved(tab)
        await add(tab, 'one.las')
      },
      async step(tab) {
        tab.recon.removeCloud(tab.recon.clouds.find((c) => c.kind === 'dense').id)
        await add(tab, 'two.las')
      },
      contents,
      also: (clouds) => clouds.length === 0,
      refusable: true,
    })
  })
})

describe('raster products', () => {
  let heights
  beforeEach(() => {
    heights = 1
    vi.spyOn(workers, 'generateDem').mockImplementation(async () => ({
      ...{ width: 2, height: 1, gsd: 1, originX: 0, originY: 1, zMin: 0, zMax: 9 },
      data: new Float32Array(2).fill(heights),
      mask: new Uint8Array(2).fill(1),
      previewBlob: new Blob([`preview ${heights}`]),
    }))
    vi.spyOn(workers, 'generateOrtho').mockImplementation(async () => ({
      ...{ width: 2, height: 1, gsd: 1, originX: 0, originY: 1 },
      cog: new Blob([`ortho ${heights}`]),
      previewBlob: new Blob([`preview ${heights}`]),
    }))
  })
  const contents = async ({ recon }) =>
    Promise.all(
      recon.rasterProducts.map(async (p) => {
        const what = p.kind === 'dem' ? p.data[0] : Number((await p.cog.text()).at(-1))
        const preview = await (await fetch(p.previewUrl)).text()
        expect(preview).toBe(`preview ${what}`)
        return [p.kind, what]
      }),
    )
  const build = async ({ recon }) => {
    await recon.generateDem({ crs: 'local', replaceMain: true })
    await recon.generateOrtho({ crs: 'local', surface: 'dem', replaceMain: true })
  }
  const prepare = async (tab) => {
    await solved(tab)
    tab.recon.importCloud({ count: 3, pos: Float64Array.of(0, 0, 1, 1, 0, 1, 0, 1, 1) }, 'ground.las')
    heights = 1
    await build(tab)
  }

  it('are each the old one or the new one', async () => {
    const { after } = await endsAnywhere({
      prepare,
      step: async (tab) => {
        heights = 2
        await build(tab)
      },
      contents,
      also: (found) => found.length === 2 && found.every(([, what]) => what === 1 || what === 2),
    })
    expect(after.map(([kind, what]) => `${kind} ${what}`).sort()).toEqual(['dem 2', 'ortho 2'])
  })

  it('are there or gone when one is removed', async () => {
    await endsAnywhere({
      prepare,
      step: ({ recon }) => recon.removeProduct(recon.dem.id),
      contents,
    })
  })
})

it('intermediate files are deleted with what names them, and nothing else goes', async () => {
  await endsAnywhere({
    async prepare(tab) {
      await solved(tab)
      await tab.images.importFeatures(
        ['a', 'b'].map((uuid) => ({ uuid, keypoints: [{ x: 1, y: 2 }], descriptors: new Uint8Array(128) })),
      )
      // As detected here, so that they can be detected again.
      for (const img of tab.images.images)
        Object.assign(img, { detectScale: 1, detectSettings: { maxDim: SIZE, maskKey: null } })
      await tab.images.save()
    },
    step: () => useIntermediateFiles().requestDeletion(),
    async contents(tab) {
      const features = []
      for (const img of tab.images.images) features.push([img.kpStatus, (await tab.images.readKeypoints(img)).length])
      return { features, clouds: tab.recon.clouds.length, maps: (await depthContents(tab))[0] }
    },
    also: ({ features, clouds, maps }, before) =>
      maps === 0 && clouds === before.clouds && JSON.stringify(features) === JSON.stringify(before.features),
  })
})

// ── The list of projects ──

describe('the list of projects', () => {
  let folder
  const granted = (dir) => Object.assign(dir, { queryPermission: async () => 'granted' })
  // A tab that has just started, over what another one left.
  async function start({ root, inFolders, dir, user = null }) {
    vi.stubGlobal('navigator', storageNavigator(root))
    const pinia = createPinia()
    setActivePinia(pinia)
    handles = new Map(inFolders)
    folder = dir
    for (const id of ['one', 'two']) opfs.clearProjectRoot(id)
    const projects = useProjectsStore()
    projects.persistenceAvailable = true
    if (user) projects.setCurrentUser(user, { restrict: true })
    await projects.loadIndex()
    return projects
  }
  const TREE = { 'images/x': 'pixels', 'data/gcps.json': '{}', 'keypoints/x.bin': 'keypoints' }
  // What the tab leaves: its storage, the handles that it keeps, and the folder.
  const leftBy = (root) => {
    const dir = granted(folder.copy())
    return { root: root.copy(), inFolders: [...handles].map(([id]) => [id, dir]), dir }
  }
  async function before() {
    const root = memoryDirectory()
    const projects = await start({ root, inFolders: [], dir: granted(memoryDirectory('survey')) })
    projects.projects = []
    for (const id of ['one', 'two']) {
      await opfs.writeProject(id, { id, name: id, formatVersion: PROJECT_FORMAT_VERSION, images: [], crs: 'local' })
      for (const [path, text] of Object.entries(TREE)) await opfs.writeProjectFile(id, path, text)
      projects.projects.push({ id, name: id, crs: 'local' })
    }
    await projects.touchProject()
    await opfs.writeIndex({ version: 1, lastOpenedId: null, projects: projects.projects })
    return leftBy(root)
  }
  // Every project of the list opens, and has all its files.
  async function contents(projects) {
    const out = []
    for (const { id, name, crs, storage } of projects.visibleProjects) {
      expect([id, (await projects.openPlan(id)).action]).toEqual([id, 'open'])
      const data = await opfs.readProject(id)
      if (!data) {
        out.push([name, 'without files'])
        continue
      }
      expect([id, data?.name]).toEqual([id, name])
      const files = {}
      for await (const { relPath, file } of opfs.walkProjectFiles(id)) files[relPath] = await file.text()
      expect([id, files]).toEqual([id, { ...TREE, 'project.json': expect.any(String) }])
      out.push([name, crs, storage ?? 'opfs'])
    }
    return out
  }
  const toFolder = (projects) => projects.moveProjectToFolder('one', folder)
  // With what an earlier move back, that did not end, left in the browser's storage.
  const toFolderWithRests = async (projects) => {
    const moved = await toFolder(projects)
    await opfs.writeFileAt(await opfs.getOpfsProjectDir('one', true), 'internal/runs/match.json', '{}')
    return moved
  }

  it.each([
    ['a move to a folder', null, toFolder],
    ['a move back to the browser', toFolderWithRests, (projects) => projects.moveProjectToBrowser('one')],
    // A project leaves the list only once its files are gone: with the list first, they could
    // stay for ever, with nothing left to delete them by.
    ['a deletion', null, (projects) => projects.deleteProjectById('one'), true],
    ['a copy', null, (projects) => projects.duplicateProject('one')],
  ])('leads to every project at any moment of %s', async (_name, first, step, canLackFiles = false) => {
    let left = await before()
    if (first) {
      expect(await first(await start(left))).toMatchObject({ ok: true })
      left = leftBy(left.root)
    }
    const old = await contents(await start({ ...left, root: left.root.copy() }))
    const root = left.root.copy()
    const projects = await start({ ...left, root })
    const states = []
    const changed = () => states.push(leftBy(root))
    root.disk.onChange = folder.disk.onChange = handleChanged = changed
    await step(projects)
    await flushPersistence()
    root.disk.onChange = folder.disk.onChange = null
    handleChanged = () => {}
    const now = await contents(await start(leftBy(root)))
    expect(now).not.toEqual(old)
    const allowed = [old, now, ...(canLackFiles ? [[['one', 'without files'], old[1]]] : [])]
    for (const [i, state] of states.entries())
      expect(allowed, `change ${i + 1} of ${states.length}`).toContainEqual(await contents(await start(state)))
    for (const once of [false, true])
      await atEveryRefusal(
        async ({ refuse, at }) => {
          discardAllPersistenceFailures()
          const full = { ...left, root: left.root.copy(), dir: granted(left.dir.copy()) }
          full.inFolders = left.inFolders.map(([id]) => [id, full.dir])
          const tab = await start(full)
          full.root.disk.refuse = full.dir.disk.refuse = refuse
          await step(tab).catch(() => {})
          await settled()
          expect(allowed, at()).toContainEqual(await contents(await start(leftBy(full.root))))
        },
        { once },
      )
  })

  // The list of a browser with a project in it and one in a folder, damaged by `damage(file)`.
  async function damaged(damage) {
    const left = await before()
    await toFolder(await start(left))
    const { root, inFolders, dir } = leftBy(left.root)
    await damage(await root.getDirectoryHandle('websfm'))
    return { root, inFolders, dir }
  }
  const listed = [
    ['one', 'local', 'folder'],
    ['two', 'local', 'opfs'],
  ]
  const write = (text) => (websfm) => opfs.writeFileAt(websfm, 'index.json', text)
  const alone = (text) => async (websfm) => {
    await websfm.removeEntry('index.backup.json')
    await write(text)(websfm)
  }

  it.each([
    ['cut short', write('{"version":1,"projects":[{"id":"o')],
    ['empty', write('')],
    ['of something else', write('[]')],
    ['cut short, without its last copy', alone('{"version":1,')],
  ])('is put together again when it is %s', async (_name, damage) => {
    const left = await damaged(damage)
    const projects = await start(left)
    const holds = (await contents(projects)).map(([name, , storage]) => [name, storage]).sort()
    expect(holds).toEqual([
      ['one', 'folder'],
      ['two', 'opfs'],
    ])
    expect(toasts.value.map((toast) => toast.title.key)).toContain('toast.projectListRebuilt')
    // It is on disk again, and so is the damaged one, for whoever wants to look.
    expect((await opfs.readIndex()).projects.map((p) => p.id).sort()).toEqual(['one', 'two'])
  })

  it('keeps a project whose own file cannot be read as it is put together again', async () => {
    const left = await damaged(async (websfm) => {
      await write('')(websfm)
      await opfs.writeFileAt(websfm, 'projects/two/project.json', '{"id":"tw')
    })
    expect((await start(left)).projects.map((p) => p.id).sort()).toEqual(['one', 'two'])
  })

  it('counts for a user only the projects that are shown', async () => {
    const left = await damaged(alone(''))
    const projects = await start({ ...left, inFolders: [], user: 'user-a' })
    expect(projects.visibleProjects).toEqual([])
    expect(toasts.value.map((toast) => toast.title.key)).not.toContain('toast.projectListRebuilt')
    expect((await opfs.readIndex()).projects.map((p) => p.id)).toEqual(['two'])
  })

  // What is saved while the move is being written down, by a run that goes on.
  it.each([
    ['to a folder', null, toFolder],
    ['back to the browser', toFolder, (projects) => projects.moveProjectToBrowser('one')],
  ])('a move %s takes along what is saved meanwhile', async (_name, first, move) => {
    let left = await before()
    if (first) {
      await first(await start(left))
      left = leftBy(left.root)
    }
    const projects = await start(left)
    const save = opfs.writeIndex
    vi.spyOn(opfs, 'writeIndex').mockImplementationOnce(async (...args) => {
      await opfs.writeProjectFile('one', 'data/gcps.json', '{"late":1}')
      return save(...args)
    })
    if (first) await projects.openPlan('one')
    expect(await move(projects)).toMatchObject({ ok: true })
    const files = {}
    for await (const { relPath, file } of opfs.walkProjectFiles('one')) files[relPath] = await file.text()
    expect(files['data/gcps.json']).toBe('{"late":1}')
  })

  it('is not written while nobody can read it, and all is there once it can be', async () => {
    const left = await damaged(() => {})
    vi.stubGlobal('navigator', storageNavigator(left.root))
    const file = await (await left.root.getDirectoryHandle('websfm')).getFileHandle('index.json')
    const text = await (await file.getFile()).text()
    const held = vi.spyOn(file, 'getFile').mockRejectedValue(new DOMException('held', 'NotReadableError'))
    const projects = await start(left)
    expect(toasts.value.map((toast) => toast.title.key)).toContain('toast.projectListUnread')
    expect(await contents(projects)).toEqual(listed)
    await expect(projects.createProject('three', 'aerial')).rejects.toThrow()
    held.mockRestore()
    expect(await (await file.getFile()).text()).toBe(text)
    expect((await start(left)).projects.map((p) => p.id)).toEqual(['one', 'two'])
  })
})

// ── Ways out of a full storage ──

describe('a storage that takes nothing more', () => {
  const full = (root) => {
    let removed = false
    root.disk.onRemove = () => (removed = true)
    return {
      // Nothing is accepted, whatever goes.
      forGood: () => (root.disk.refuse = refuseAll),
      // Room again once something went.
      untilFreed: () => (root.disk.refuse = () => removed || refuseAll()),
    }
  }
  const refuseAll = () => {
    throw new DOMException('The storage is full', 'QuotaExceededError')
  }
  const has = async (root, pattern) => (await filesOf(root)).some((path) => pattern.test(path))
  const first = ({ images }) => images.images[0]

  // What each way removes though no write at all is accepted.
  it.each([
    [
      'deleting the intermediate files',
      () => useIntermediateFiles().requestDeletion(),
      () => [/^depthmaps\/.*\.bin$/, /^descriptors\//],
    ],
    ['clearing the derived data', ({ recon }) => recon.clearDerived(), () => [/^depthmaps\//, /^products\//]],
    ['removing a product', ({ recon }) => recon.removeProduct('dem-1'), () => [/^products\/dem-1/]],
    [
      'deleting the keypoints of a photo',
      (tab) => tab.images.clearKeypoints(first(tab).id),
      (tab) => [new RegExp(`^(keypoints|descriptors)/${first(tab).uuid}`)],
    ],
    [
      'removing a photo',
      (tab) => tab.images.removeImage(first(tab).id),
      (tab) => [new RegExp(`^(keypoints|descriptors|images-derived)/${first(tab).uuid}`)],
    ],
    [
      'deleting the project',
      ({ projects }) => projects.deleteProjectById(PROJECT),
      () => [/^images\//, /^project\.json$/],
    ],
  ])('gives room by %s', async (_name, way, gone) => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await solved(tab, { keepPhotos: true })
    for (const img of tab.images.images)
      Object.assign(img, { detectScale: 1, detectSettings: { maxDim: SIZE, maskKey: maskKeyOf(img) } })
    await opfs.saveProduct(PROJECT, 'dem', {
      ...{ id: 'dem-1', kind: 'dem', width: 1, height: 1, data: new Float32Array(1), mask: new Uint8Array(1) },
    })
    tab.recon.rasterProducts = await Promise.all([opfs.loadProduct(PROJECT, 'dem', 'dem-1')]).then(([dem]) => [
      { ...dem, id: 'dem-1' },
    ])
    await opfs.saveImageDerived(PROJECT, first(tab).uuid, 'thumb', new Blob(['thumb']))
    await flushPersistence()
    const patterns = gone(tab)
    for (const pattern of patterns) expect(await has(root, pattern), `${pattern} before`).toBe(true)
    full(root).forGood()
    await way(tab)
    await settled()
    for (const pattern of patterns) expect(await has(root, pattern), `${pattern}`).toBe(false)
  })

  const importOne = ({ images }) =>
    images.importFeatures([{ uuid: images.images[0].uuid, keypoints: [{ x: 1, y: 2 }], descriptors: null }])
  // A save that waits for another one waits for the answer with it, when that finds no room: the
  // question must not wait for it.
  it.each([
    ['a photo', ({ images }) => images.addImages([new File(['c'], 'c.jpg', { type: 'image/jpeg' })])],
    ['the project', ({ images }) => images.save()],
    ['the features of a photo', (tab) => importOne(tab)],
    ['the project with new features', (tab) => importOne(tab), /^project\.json/],
    ['matches', () => useMatchesStore().importMatches([{ uuidA: 'a', uuidB: 'b', matches: [[1, 1]] }])],
    ['the model', ({ recon }) => recon.renameCloud('s', 'Other')],
    ['the list of projects', ({ projects }) => projects.touchProject()],
  ])(
    'asks where to go on at once when %s finds no room',
    async (_name, save, only = null) => {
      const root = memoryDirectory()
      const tab = await open(root)
      await withPhotos(tab)
      await solved(tab, { keepPhotos: true })
      await flushPersistence()
      let saved
      await new Promise((asked) => {
        setStorageFullHandler(async () => (asked(), false))
        root.disk.refuse = (name) => (!only || only.test(name)) && refuseAll()
        saved = save(tab)
      })
      await Promise.resolve(saved).catch(() => {})
      await settled()
      setStorageFullHandler(null)
      expect(persistenceFailures.value.length).toBeGreaterThan(0)
    },
    10_000,
  )

  it('has room for the list when a project goes to a folder', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await tab.projects.touchProject()
    await flushPersistence()
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    full(root).untilFreed()
    // As the question about a full storage moves it.
    expect(await tab.projects.moveProjectToFolder(PROJECT, folder, { keepBrowserCopy: true })).toMatchObject({
      ok: true,
    })
    expect((await opfs.readIndex()).projects[0]).toMatchObject({ storage: 'folder' })
    opfs.clearProjectRoot(PROJECT)
  })

  it('leaves nothing in the browser of a move back that has no room', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await tab.projects.touchProject()
    await flushPersistence()
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    await tab.projects.moveProjectToFolder(PROJECT, folder)
    // Room for a file or two, not for all.
    let files = 0
    root.disk.refuse = (_name, at) => {
      if (at === 'open' && ++files > 2) refuseAll()
    }
    expect(await tab.projects.moveProjectToBrowser(PROJECT)).toMatchObject({ ok: false })
    expect(persistenceFailures.value).toEqual([])
    expect(await has(root, /^(images|masks|keypoints|project)/)).toBe(false)
    opfs.clearProjectRoot(PROJECT)
  })

  // A refused list only: the copy itself has room.
  const refuseList = (root) =>
    (root.disk.refuse = (name) => {
      if (/^index\./.test(name)) refuseAll()
    })

  it('leaves a project in its folder when the move back cannot be written down', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await tab.projects.touchProject()
    await flushPersistence()
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    await tab.projects.moveProjectToFolder(PROJECT, folder)
    const files = Object.keys(await treeOf(folder))
    refuseList(root)
    expect(await tab.projects.moveProjectToBrowser(PROJECT)).toMatchObject({ ok: false })
    expect([handles.size, tab.projects.projects[0].storage]).toEqual([1, 'folder'])
    expect(await has(root, /^(images|masks|keypoints|project)/)).toBe(false)
    expect(Object.keys(await treeOf(folder))).toEqual(files)
    expect(persistenceFailures.value).toEqual([])
    root.disk.refuse = null
    expect(await tab.projects.moveProjectToBrowser(PROJECT)).toMatchObject({ ok: true })
    expect(await has(root, /^images\//)).toBe(true)
  })

  it('still has an unsaved change of the list after a move that failed', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await tab.projects.touchProject()
    await flushPersistence()
    refuseList(root)
    await tab.projects.renameProject(PROJECT, 'Quarry').catch(() => {})
    await settled()
    expect(await tab.projects.moveProjectToFolder(PROJECT, memoryDirectory('survey'))).toMatchObject({ ok: false })
    root.disk.refuse = null
    await retryPersistence()
    const [entry] = (await opfs.readIndex()).projects
    expect([entry.name, entry.storage]).toEqual(['Quarry', undefined])
  })

  it('leaves a project where it is when its move cannot be written down', async () => {
    const root = memoryDirectory()
    const tab = await open(root)
    await withPhotos(tab)
    await tab.projects.touchProject()
    await flushPersistence()
    full(root).forGood()
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    expect(await tab.projects.moveProjectToFolder(PROJECT, folder)).toMatchObject({ ok: false })
    expect([handles.size, tab.projects.projects[0].storage]).toEqual([0, undefined])
    root.disk.refuse = null
    await retryPersistence()
    expect((await opfs.readIndex()).projects[0].storage).toBeUndefined()
    expect(await has(root, /^images\//)).toBe(true)
    // Nothing of it is in the folder, so that this can be chosen again.
    expect(await tab.projects.moveProjectToFolder(PROJECT, folder)).toMatchObject({ ok: true })
    opfs.clearProjectRoot(PROJECT)
  })
})
