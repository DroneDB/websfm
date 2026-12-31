// Projects kept in a dataset, end to end: the real stores over an in-memory storage.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { memoryDirectory, storageNavigator, treeOf } from './testOpfs.js'
import { stageProject, writeProjectSource } from '../utils/opfs/projects.js'
import * as opfs from '../utils/opfs.js'
import { useImagesStore } from './useImagesStore.js'
import { useGcpsStore } from './useGcpsStore.js'
import { useProjectMerge } from '../composables/useProjectMerge.js'
import { useProjectsStore } from './useProjectsStore.js'
import { lastDialogSettings } from '../composables/useDialogSettings.js'
import { stamped } from '../core/earlierDefaults.js'
import { flushPersistence, persistenceFailures } from '../utils/persistence.js'
import { readProjectFileInfo } from '../utils/projectFile.js'
import { readZipIndex, zipEntryBlob, zipParts } from '../utils/zip.js'

vi.mock('../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))

// The folders of folder projects: IndexedDB is a browser API.
const handles = new Map()
vi.mock('../utils/handleStore.js', () => ({
  saveProjectHandle: async (id, handle) => void handles.set(id, handle),
  loadProjectHandle: async (id) => handles.get(id) ?? null,
  deleteProjectHandle: async (id) => void handles.delete(id),
}))

// One browser profile: its storage, and the stores of a fresh page over it.
function browser(root = memoryDirectory()) {
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  return { root, projects, images: useImagesStore() }
}

const projectDir = async (root, id) =>
  (await (await root.getDirectoryHandle('websfm')).getDirectoryHandle('projects')).getDirectoryHandle(id)
const projectTree = async (root, id) => treeOf(await projectDir(root, id))

const photo = (name, text) => new File([text], name, { type: 'image/jpeg', lastModified: 5 })
const LINK = { org: 'acme', ds: 'quarry', path: 'local_processing/Quarry/Quarry.websfm', hash: 'h1' }

async function open({ projects, images }, id) {
  expect((await projects.openPlan(id)).action).toBe('open')
  const data = await projects.switchProject(id)
  projects.endSwitch()
  await images.restoreImages(data.images, id, null, { groups: data.imageGroups })
  return data
}

// What the content of a project is, but for its photos' records.
const DOCUMENTS = {
  'data/gcps.json': JSON.stringify({ crs: 'EPSG:32632', gcps: [{ id: 'g1', x: 1, y: 2, z: 3, obs: [['a', 4, 5]] }] }),
  'internal/dialogs.json': JSON.stringify({ 'match-features': { ratioThreshold: 0.7, minMatches: 20 } }),
  'matches/matches.json': JSON.stringify({ binaryFiles: { pairs: { name: 'matches.json.g1.pairs.bin', bytes: 4 } } }),
  'matches/matches.json.g1.pairs.bin': 'pair',
  'reconstruction/reconstruction.json': JSON.stringify({
    clouds: [{ id: 'c1', kind: 'sparse', createdAt: 1 }],
    binaryFiles: { 'c1.pos': { name: 'reconstruction.json.g1.c1.pos.bin', bytes: 6 } },
  }),
  'reconstruction/reconstruction.json.g1.c1.pos.bin': 'points',
  'products/dem-1.json': JSON.stringify({
    kind: 'dem',
    basedOn: [{ id: 'c0', kind: 'dense', createdAt: 0 }],
    binaryFiles: { data: { name: 'dem-1.json.g1.data.bin', bytes: 2 } },
  }),
  'products/dem-1.json.g1.data.bin': 'zz',
  'lod/c1.lod': 'octree',
}
const NOT_SAVED = {
  'images-derived/x.thumb': 'thumb',
  'internal/log.ndjson': '{}',
  'runs/detect.json': '{}',
}

// A project made from two dataset photos (same file name) and one of this computer, in
// browser storage or in `folder`.
async function seed({ folder = null } = {}) {
  const here = browser()
  const { projects, images } = here
  const id = folder
    ? (await projects.createFolderProject('Quarry', 'aerial', 'EPSG:32632', folder, { confirmed: true })).id
    : await projects.createProject('Quarry', 'aerial', 'EPSG:32632')
  projects.endSwitch()
  const a = photo('DJI_0001.JPG', 'first photo')
  const b = photo('DJI_0001.JPG', 'second photo!')
  const own = photo('own.jpg', 'not in the dataset')
  const dims = { width: 4000, height: 3000 }
  await images.addImages([a, b, own], null, {
    extras: new Map([a, b, own].map((file) => [file, { dims }])),
    datasetPhotos: new Map([
      [a, { path: 'f1/DJI_0001.JPG', hash: 'ha', name: 'f1_DJI_0001.JPG' }],
      [b, { path: 'f2/DJI_0001.JPG', hash: 'hb', name: 'f2_DJI_0001.JPG' }],
    ]),
  })
  const [first] = images.images
  await images.updateMask(first.id, new Blob(['mask']))
  images.updateDepth(first.id, new Blob(['depth']))
  Object.assign(first, { kpStatus: 'done', kpCount: 2 })
  await images.save()
  const files = {
    ...DOCUMENTS,
    ...NOT_SAVED,
    [`keypoints/${first.uuid}.bin`]: 'keypoints',
    [`descriptors/${first.uuid}.u8`]: 'descriptors',
  }
  for (const [path, text] of Object.entries(files)) await writeProjectSource(id, path, text)
  await flushPersistence()
  await projects.setDatasetLink(id, { ...LINK, hash: undefined, limits: { detail: 'medium' } })
  return { ...here, id }
}

async function saveToDataset({ projects, id }, options) {
  const plan = await projects.planDatasetSave(id)
  const built = await plan.open(options)
  return { plan, ...built }
}

const entriesOf = async (blob) => (await readZipIndex(blob)).map((e) => e.name)

// A source read in ranges, as a file on a server: no Blob, only size and slice.
function ranged(blob, counter = { bytes: 0 }, from = 0, to = blob.size) {
  return {
    size: to - from,
    counter,
    slice: (start, end = to - from) => ranged(blob, counter, from + start, from + end),
    async arrayBuffer() {
      counter.bytes += to - from
      return blob.slice(from, to).arrayBuffer()
    },
    stream() {
      counter.bytes += to - from
      return blob.slice(from, to).stream()
    },
  }
}

const originals = { ha: 'first photo', hb: 'second photo!' }
const supply = async (projects, id, references) => {
  for (const ref of references) await projects.storeOriginal(id, ref.uuid, ranged(new Blob([originals[ref.hash]])))
}

// The photo records as the project holds them.
const photos = (images) =>
  images.images.map((img) => ({
    uuid: img.uuid,
    name: img.name,
    originalName: img.originalName ?? null,
    datasetPath: img.datasetPath ?? null,
    hash: img.hash ?? null,
    kpStatus: img.kpStatus,
    kpCount: img.kpCount,
    mask: !!img.mask,
    depth: !!img.depth,
    width: img.meta?.width,
  }))

beforeEach(() => vi.restoreAllMocks())

describe('a project saved to a dataset', () => {
  it('leaves out the dataset photos, at exactly the planned size', async () => {
    const source = await seed()
    const [a, b, own] = source.images.images
    expect(a.name).toBe('f1_DJI_0001.JPG')
    const { plan, blob, size } = await saveToDataset(source)
    expect(blob.size).toBe(size)
    expect(size).toBe(plan.sizes.withoutDepthmaps)
    expect(plan.sizes.withDepthmaps).toBeGreaterThan(size)
    const names = await entriesOf(blob)
    expect(names.slice(0, 2)).toEqual(['manifest.json', 'data/dronedb.json'])
    expect(names).toContain(`images/${own.uuid}`)
    expect(names).toContain('lod/c1.lod')
    for (const out of [`images/${a.uuid}`, `images/${b.uuid}`, ...Object.keys(NOT_SAVED)])
      expect(names).not.toContain(out)
    expect(names.some((n) => n.startsWith('depthmaps/'))).toBe(false)
    expect((await readZipIndex(blob)).every((e) => e.method === 0)).toBe(true)
    expect(plan.references).toEqual([
      { uuid: a.uuid, path: 'f1/DJI_0001.JPG', hash: 'ha' },
      { uuid: b.uuid, path: 'f2/DJI_0001.JPG', hash: 'hb' },
    ])
    expect(plan.summary).toEqual({
      photos: 3,
      megapixels: 36,
      workingMegapixels: 2.25,
      detail: 'medium',
      photoBytes: 'first photo'.length + 'second photo!'.length + 'not in the dataset'.length,
    })

    const full = await saveToDataset(source, { includeDepthmaps: true })
    expect(full.blob.size).toBe(plan.sizes.withDepthmaps)
    expect(await entriesOf(full.blob)).toContain(`depthmaps/${a.uuid}.png`)
  })

  it('states the detail of the depth maps it has, not the one it was started for', async () => {
    const source = await seed()
    const { uuid } = source.images.images[0]
    const detail = async () => (await source.projects.planDatasetSave(source.id)).summary.detail
    const lastRun = (file) => writeProjectSource(source.id, 'internal/dialogs.json', JSON.stringify(file))
    await lastRun({ 'depth-maps': { quality: 'low' } })
    expect(await detail()).toBe('low')
    // An earlier file leaves out Medium, the default then; one of today the automatic detail,
    // which is none before a run chose one, also for a project started with it.
    await source.projects.setDatasetLink(source.id, { limits: { detail: 'auto' } })
    await lastRun({ 'version': 2, 'depth-maps': {} })
    expect(await detail()).toBe('medium')
    await lastRun(stamped({ 'depth-maps': {} }))
    expect(await detail()).toBeNull()
    // Then the one it kept, and that of a last run that named its own.
    await source.projects.setDepthDetail(source.id, { detail: 'medium', work: 'w' })
    expect(await detail()).toBe('medium')
    await lastRun(stamped({ 'depth-maps': { quality: 'low' } }))
    expect(await detail()).toBe('low')
    const maps = [{ uuid, width: 2000, height: 1500 }]
    await writeProjectSource(source.id, 'depthmaps/index.json', JSON.stringify({ version: 1, maps }))
    expect(await detail()).toBe('high')
  })

  it('states the depth maps of the photos of the main sparse model', async () => {
    const source = await seed()
    const [a, b] = source.images.images
    const clouds = [
      { id: 'c1', kind: 'sparse', cameras: [{ uuid: a.uuid }] },
      { id: 'c2', kind: 'sparse', cameras: [{ uuid: a.uuid }, { uuid: b.uuid }] },
    ]
    const model = JSON.stringify({ mainSparseId: 'c2', clouds })
    await writeProjectSource(source.id, 'reconstruction/reconstruction.json', model)
    expect((await source.projects.planDatasetSave(source.id)).summary.workingMegapixels).toBe(1.5)
  })

  it('keeps a photo whose dataset entry changed inside the file', async () => {
    const source = await seed()
    const [a, b] = source.images.images
    const plan = await source.projects.planDatasetSave(source.id, {
      datasetHashes: new Map([['f1/DJI_0001.JPG', 'ha']]),
    })
    const names = await entriesOf((await plan.open()).blob)
    expect(names).toContain(`images/${b.uuid}`)
    expect(names).not.toContain(`images/${a.uuid}`)
  })

  it('leaves out files that are not the project’s, which are no change of it either', async () => {
    const source = await seed()
    const before = await saveToDataset(source, { includeDepthmaps: true })
    for (const path of [
      'offer.pdf',
      'contracts/offer.pdf',
      'contracts/terms.json',
      'data/customers.json',
      'images/IMG_0001.JPG',
      'images/private/IMG_0002.JPG',
      'masks/passport.png',
      'keypoints/notes.json',
      'depthmaps/section.png',
      'matches/fixtures.json',
      'products/prices.json',
      'lod/flight.mp4',
      'internal/salaries.json',
    ])
      await writeProjectSource(source.id, path, 'private')
    const after = await saveToDataset(source, { includeDepthmaps: true })
    expect(await entriesOf(after.blob)).toEqual(await entriesOf(before.blob))
    expect(after.plan.revision).toBe(before.plan.revision)
    expect(await source.projects.refreshRevision(source.id)).toBe(before.plan.revision)
  })

  it('stops when a file changes after the plan', async () => {
    const source = await seed()
    const plan = await source.projects.planDatasetSave(source.id)
    const built = await plan.open()
    await writeProjectSource(source.id, 'lod/c1.lod', 'a longer octree')
    await expect(built.check()).rejects.toMatchObject({ code: 'changed' })
    await expect(plan.open()).rejects.toMatchObject({ code: 'changed' })
  })

  it('opens in another browser with the same content, and stays saved until it changes', async () => {
    const source = await seed()
    const before = photos(source.images)
    const { blob, plan } = await saveToDataset(source, { includeDepthmaps: true })
    await source.projects.markSaved(source.id, { hash: 'h1', revision: plan.revision })
    expect(source.projects.stateOf(source.id)).toBe('saved')

    const there = browser()
    const res = await there.projects.importDatasetProject(ranged(blob), { link: LINK })
    expect(res.id).toBe(source.id)
    expect(res.references).toEqual(plan.references)
    expect(there.projects.stateOf(res.id)).toBe('saved')
    await supply(there.projects, res.id, res.references)
    await open(there, res.id)
    expect(photos(there.images)).toEqual(before)

    const tree = await projectTree(there.root, res.id)
    for (const [path, text] of Object.entries(DOCUMENTS)) expect(tree[path], path).toBe(text)
    expect(tree['data/dronedb.json']).toBeUndefined()
    // The next Match starts with the settings of the last one.
    expect(await lastDialogSettings('match-features', { ratioThreshold: 0.8, minMatches: 15 })).toEqual({
      ratioThreshold: 0.7,
      minMatches: 20,
    })

    // Opening and saving again changes no content.
    await there.images.save()
    await there.projects.refreshRevision(res.id)
    expect(there.projects.stateOf(res.id)).toBe('saved')
    there.images.setImageNote(there.images.images[0].id, 'look at this')
    await flushPersistence()
    await there.projects.refreshRevision(res.id)
    expect(there.projects.stateOf(res.id)).toBe('changed')
  })

  it('opens without the pixels of a missing photo, and loses nothing by saving', async () => {
    const source = await seed()
    const { blob } = await saveToDataset(source, { includeDepthmaps: true })
    const there = browser()
    const res = await there.projects.importDatasetProject(blob, { link: LINK })
    const [missing, other] = res.references
    await supply(there.projects, res.id, [other])
    await open(there, res.id)
    const img = there.images.images[0]
    expect(img).toMatchObject({ sourceMissing: true, previewFailed: true, url: null, kpStatus: 'done', kpCount: 2 })
    expect(there.images.images[1].sourceMissing).toBe(false)
    const first = photos(there.images)
    expect(first[0]).toMatchObject({ mask: true, depth: true, datasetPath: missing.path, hash: missing.hash })

    await there.images.save()
    await open(there, res.id)
    expect(photos(there.images)).toEqual(first)
    expect(await there.images.supplyOriginal(missing.uuid, ranged(new Blob([originals.ha])))).toBe(true)
    expect(there.images.images[0]).toMatchObject({ sourceMissing: false, previewFailed: false })
    expect(there.images.images[0].url).toBeTruthy()
    await there.images.save()
    await open(there, res.id)
    expect(there.images.images[0].sourceMissing).toBe(false)
    expect(photos(there.images)).toEqual(first)
  })
})

describe('a project file of a dataset opened as a file of this computer', () => {
  it('is a new project, which names itself when it is saved', async () => {
    const source = await seed()
    const { blob } = await saveToDataset(source)
    const id = await source.projects.importProject(new File([blob], 'Quarry.websfm'))
    expect((await projectTree(source.root, id))['data/dronedb.json']).toBeUndefined()

    // Also from a copy that kept the document of the other project.
    await writeProjectSource(id, 'data/dronedb.json', JSON.stringify({ projectId: source.id }))
    const copy = await source.projects.duplicateProject(id)
    expect((await projectTree(source.root, copy.id))['data/dronedb.json']).toBeUndefined()
    const saved = await (await source.projects.planDatasetSave(id, { location: LINK })).open()
    expect((await entriesOf(saved.blob)).filter((n) => n === 'data/dronedb.json')).toHaveLength(1)
    expect((await readProjectFileInfo(saved.blob)).projectId).toBe(id)
  })
})

describe('choosing the folder of a project again', () => {
  const folderOf = async (id) => {
    const folder = memoryDirectory('folder')
    await opfs.writeFileAt(folder, 'project.json', JSON.stringify({ id, name: 'Found' }))
    return folder
  }

  it('takes the folder of this project or of none here, not that of another one', async () => {
    const { projects } = browser()
    projects.setCurrentUser('user-a', { restrict: true })
    const theirs = await projects.createProject('Theirs', 'aerial')
    projects.setCurrentUser('user-b', { restrict: true })
    const other = await projects.createProject('Other', 'aerial')
    const lost = await projects.createProject('Lost', 'aerial')
    projects.endSwitch()
    for (const id of [theirs, other]) {
      expect(await projects.relinkProjectFolder(lost, await folderOf(id))).toMatchObject({ ok: false })
      expect(handles.has(lost)).toBe(false)
      expect(projects.projects.find((p) => p.id === lost).storage).toBeUndefined()
    }
    for (const id of [lost, 'a-project-of-another-browser']) {
      const folder = await folderOf(id)
      expect(await projects.relinkProjectFolder(lost, folder)).toEqual({ ok: true })
      expect(handles.get(lost)).toBe(folder)
    }
    opfs.clearProjectRoot(lost)
  })
})

describe('a project in a folder that this tab has not connected', () => {
  it('has no revision, and keeps the one it had', async () => {
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    const { projects, id } = await seed({ folder })
    const revision = await projects.refreshRevision(id)
    opfs.clearProjectRoot(id)
    await expect(projects.refreshRevision(id)).rejects.toThrow('connect to the folder first')
    expect(projects.projects.find((p) => p.id === id).revision).toBe(revision)
    await projects.openPlan(id)
    expect(await projects.refreshRevision(id)).toBe(revision)
  })
})

describe('replacing the local copy', () => {
  // The project saved as `blob`, then changed locally; a second project stays open.
  async function changedCopy() {
    const source = await seed()
    const { blob } = await saveToDataset(source)
    const { projects, images, root, id } = source
    await writeProjectSource(id, 'data/gcps.json', '{"gcps":[]}')
    await writeProjectSource(id, 'data/local-only.json', '{}')
    await flushPersistence()
    await projects.createProject('Other', 'aerial')
    projects.endSwitch()
    images.clearAll()
    return { blob, projects, root, id, tree: await projectTree(root, id) }
  }

  const failing = (blob, fail) => {
    const source = ranged(blob)
    const slice = source.slice
    source.slice = (start, end) => {
      const part = slice(start, end)
      const stream = part.stream.bind(part)
      part.stream = () => fail(part, stream)
      return part
    }
    return source
  }

  it('is refused without being asked for', async () => {
    const { blob, projects } = await changedCopy()
    await expect(projects.importDatasetProject(blob, { link: LINK })).rejects.toMatchObject({ code: 'exists' })
  })

  it.each([
    [
      'the download fails',
      () => new ReadableStream({ pull: (c) => c.error(new Error('network is gone')) }),
      /network is gone/,
    ],
    ['the bytes are damaged', () => new Blob(['damaged']).stream(), /arrived damaged/],
  ])('leaves it as it was when %s', async (_what, stream, message) => {
    const { blob, projects, root, id, tree } = await changedCopy()
    let n = 0
    const source = failing(blob, (_part, real) => (++n === 4 ? stream() : real()))
    await expect(projects.importDatasetProject(source, { link: LINK, replace: true })).rejects.toThrow(message)
    expect(await projectTree(root, id)).toEqual(tree)
    expect(persistenceFailures.value).toEqual([])
  })

  it('leaves it as it was when cancelled', async () => {
    const { blob, projects, root, id, tree } = await changedCopy()
    const abort = new AbortController()
    await expect(
      projects.importDatasetProject(blob, {
        link: LINK,
        replace: true,
        signal: abort.signal,
        onProgress: ({ done }) => done === 3 && abort.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(await projectTree(root, id)).toEqual(tree)
  })

  it('takes the dataset copy and keeps the originals it already has', async () => {
    const { blob, projects, root, id } = await changedCopy()
    const res = await projects.importDatasetProject(blob, { link: { ...LINK, hash: 'h2' }, replace: true })
    expect(res).toMatchObject({ id, replaced: true, references: [] })
    const tree = await projectTree(root, id)
    expect(tree['data/gcps.json']).toBe(DOCUMENTS['data/gcps.json'])
    expect(tree['data/local-only.json']).toBeUndefined()
    expect(tree['runs/detect.json']).toBeUndefined()
    expect(Object.keys(tree).filter((p) => p.startsWith('images/') && !p.endsWith('.csv'))).toHaveLength(3)
    expect(Object.keys(tree).some((p) => p.startsWith('.websfm-incoming'))).toBe(false)
    expect(projects.visibleProjects.find((p) => p.id === id).dataset.savedHash).toBe('h2')
    expect(projects.stateOf(id)).toBe('saved')
  })

  it('finishes at the next open when it was interrupted after the download', async () => {
    const { blob, projects, root, id } = await changedCopy()
    const dir = await projectDir(root, id)
    const data = await dir.getDirectoryHandle('data')
    const removeEntry = dir.removeEntry
    let interrupted = false
    dir.removeEntry = async (name, options) => {
      if (name === 'data' && !interrupted) {
        interrupted = true
        throw new Error('the tab closed')
      }
      return removeEntry.call(dir, name, options)
    }
    await expect(projects.importDatasetProject(blob, { link: LINK, replace: true })).rejects.toThrow('the tab closed')
    expect(data.children.has('local-only.json')).toBe(true)
    await projects.openPlan(id)
    const tree = await projectTree(root, id)
    expect(tree['data/local-only.json']).toBeUndefined()
    expect(tree['data/gcps.json']).toBe(DOCUMENTS['data/gcps.json'])
    expect(await opfs.readProject(id)).toMatchObject({ id, name: 'Quarry' })
  })
})

describe('a project in a folder that holds other files', () => {
  const FOREIGN = {
    'offer.pdf': 'offer',
    'contracts/offer.pdf': 'offer',
    'images/holiday.jpg': 'holiday',
    'images/private/holiday.jpg': 'holiday',
    'masks/passport.png': 'passport',
    'data/customers.json': '{}',
    'products/prices.json': '{}',
    'internal/runs/marathon.pdf': 'marathon',
    'internal/runs/dataset-photos/holiday.jpg': 'holiday',
    'internal/history/family.json': '{}',
  }
  const OWN = {
    'data/measurements.json': '{}',
    'internal/runs/detect.json': '{}',
    'internal/runs/dataset-photos/pending.json': '{}',
    'internal/runs/dataset-photos/12.jpg': 'half a photo',
    'internal/runs/dataset-photos/0b5e7c1a-3f7d-4c55-9a51-6f0c2f1f9d11': 'half a photo',
    'internal/history/gcps.1700000000000.json': '{}',
    'internal/backups/data/gcps.json.v3.bak': '{}',
  }

  // Saved as `blob`, then changed: files of its own, and a photo the saved one lacks.
  async function changedFolder() {
    const folder = Object.assign(memoryDirectory('survey'), { queryPermission: async () => 'granted' })
    for (const [path, text] of Object.entries(FOREIGN)) await opfs.writeFileAt(folder, path, text)
    const source = await seed({ folder })
    const { projects, images, id } = source
    const uuids = images.images.map((image) => image.uuid)
    const { blob } = await saveToDataset(source)
    for (const [path, text] of Object.entries(OWN)) await writeProjectSource(id, path, text)
    await images.addImages([photo('late.jpg', 'a later photo')])
    const late = images.images.at(-1).uuid
    await images.save()
    await flushPersistence()
    await projects.createProject('Other', 'aerial')
    projects.endSwitch()
    images.clearAll()
    return { folder, blob, projects, id, uuids, late }
  }

  async function expectReplaced({ folder, late }) {
    const tree = await treeOf(folder)
    expect(tree).toMatchObject(FOREIGN)
    expect(tree['data/gcps.json']).toBe(DOCUMENTS['data/gcps.json'])
    for (const path of [...Object.keys(OWN), `images/${late}`]) expect(tree[path], path).toBeUndefined()
    expect(Object.keys(tree).some((path) => path.startsWith('.websfm-incoming'))).toBe(false)
  }

  it('keeps them when the dataset copy replaces it', async () => {
    const project = await changedFolder()
    await project.projects.importDatasetProject(project.blob, { link: LINK, replace: true })
    await expectReplaced(project)
    expect(project.projects.stateOf(project.id)).toBe('saved')
  })

  it('keeps them when an interrupted replacement is finished at the next open', async () => {
    const project = await changedFolder()
    const images = await project.folder.getDirectoryHandle('images')
    const { removeEntry } = images
    images.removeEntry = async () => {
      images.removeEntry = removeEntry
      throw new Error('the tab closed')
    }
    await expect(project.projects.importDatasetProject(project.blob, { link: LINK, replace: true })).rejects.toThrow(
      'the tab closed',
    )
    await project.projects.openPlan(project.id)
    await expectReplaced(project)
  })

  it.each([
    ['in the project file', 2],
    ['downloaded after it', 0],
  ])('is not replaced when one of them has the name of a photo %s', async (_, index) => {
    const { folder, blob, projects, id, uuids } = await changedFolder()
    const uuid = uuids[index]
    await opfs.updateProject(id, (data) => ({ ...data, images: data.images.filter((r) => r.uuid !== uuid) }))
    const before = await treeOf(folder)
    await expect(projects.importDatasetProject(blob, { link: LINK, replace: true })).rejects.toMatchObject({
      code: 'occupied',
      message: expect.stringContaining(`images/${uuid}`),
    })
    expect(await treeOf(folder)).toEqual(before)
  })

  it('is replaced over the features that a removed photo left behind', async () => {
    const { folder, blob, projects, id, uuids } = await changedFolder()
    const [uuid] = uuids
    await opfs.updateProject(id, (data) => ({ ...data, images: data.images.filter((r) => r.uuid !== uuid) }))
    await opfs.deleteImage(id, uuid)
    await opfs.deleteMask(id, uuid)
    await writeProjectSource(id, `keypoints/${uuid}.bin`, 'left behind')
    const res = await projects.importDatasetProject(blob, { link: LINK, replace: true })
    expect(res.references.map((r) => r.uuid)).toEqual([uuid])
    expect((await treeOf(folder))[`keypoints/${uuid}.bin`]).toBe('keypoints')
  })

  it.each(['connected', 'not connected'])(
    'is left whole when the project is removed from the list (%s)',
    async (how) => {
      const { folder, projects, id } = await changedFolder()
      const before = await treeOf(folder)
      if (how === 'not connected') opfs.clearProjectRoot(id)
      await projects.deleteProjectById(id)
      expect(projects.projects.some((p) => p.id === id)).toBe(false)
      expect(await treeOf(folder)).toEqual(before)
    },
  )
})

describe('a project file that cannot be opened', () => {
  async function rewritten(blob, name, change) {
    const entries = []
    for (const e of await readZipIndex(blob)) {
      let text = await (await zipEntryBlob(blob, e)).text()
      if (e.name === name) text = JSON.stringify(change(JSON.parse(text)))
      entries.push({ name: e.name, data: text })
    }
    return new Blob(await zipParts(entries))
  }

  it.each([
    ['newer-build', 'data/dronedb.json', (d) => ({ ...d, hubBuild: d.hubBuild + 1 })],
    ['newer-format', 'manifest.json', (d) => ({ ...d, version: d.version + 1 })],
    ['newer-format', 'project.json', (d) => ({ ...d, formatVersion: d.formatVersion + 1 })],
    ['newer-format', 'project.json', (d) => ({ ...d, newestAppVersion: '99.0.0' })],
    ['invalid', 'data/dronedb.json', (d) => ({ ...d, references: [{ uuid: '../x', path: 'a', hash: 'h' }] })],
  ])('is refused as %s from a few ranges, with nothing written', async (code, name, change) => {
    const source = await seed()
    const file = ranged(await rewritten((await saveToDataset(source)).blob, name, change))
    const there = browser()
    await expect(there.projects.importDatasetProject(file, { link: LINK })).rejects.toMatchObject({ code })
    await expect(there.projects.importProject(file)).rejects.toMatchObject({ code })
    expect(there.root.children.size).toBe(0)
  })

  it('passes on the failure of its source', async () => {
    const source = ranged((await saveToDataset(await seed())).blob)
    source.slice = () => ({ size: 0, arrayBuffer: () => Promise.reject(new Error('session ended')) })
    await expect(readProjectFileInfo(source)).rejects.toThrow('session ended')
  })

  it('is judged without reading its large entries', async () => {
    const source = await seed()
    await writeProjectSource(source.id, 'lod/c1.lod', 'x'.repeat(1_000_000))
    const file = ranged((await saveToDataset(source)).blob)
    const info = await readProjectFileInfo(file)
    expect(info.dataset.summary.photos).toBe(3)
    expect(file.counter.bytes).toBeLessThan(200_000)
  })
})

describe('the users of one browser profile', () => {
  it('see and reach only their own projects, and keep the others in the list', async () => {
    const a = browser()
    a.projects.setCurrentUser('user-a', { restrict: true })
    const id = await a.projects.createProject('Mine', 'aerial')
    a.projects.endSwitch()

    const b = browser(a.root)
    b.projects.setCurrentUser('user-b', { restrict: true })
    expect(await b.projects.loadIndex()).toBeNull()
    expect(b.projects.visibleProjects).toEqual([])
    for (const act of [
      () => b.projects.switchProject(id),
      () => b.projects.openPlan(id),
      () => b.projects.duplicateProject(id),
      () => b.projects.deleteProjectById(id),
      () => b.projects.exportProject(id),
      () => b.projects.planDatasetSave(id),
      () => b.projects.renameProject(id, 'Theirs'),
    ])
      await expect(act()).rejects.toMatchObject({ code: 'not-owned' })
    const folder = memoryDirectory('folder')
    await writeProjectSource(id, 'project.json', 'unused')
    const handle = await folder.getFileHandle('project.json', { create: true })
    const writable = await handle.createWritable()
    await writable.write(JSON.stringify({ id, name: 'Mine' }))
    await writable.close()
    expect(await b.projects.adoptFolderProject(folder)).toMatchObject({ ok: false })

    await b.projects.createProject('Theirs', 'aerial')
    const index = await opfs.readIndex()
    expect(index.projects.map((p) => [p.name, p.userId])).toEqual([
      ['Mine', 'user-a'],
      ['Theirs', 'user-b'],
    ])

    // Nobody signed in: nothing to see, nothing to create. Without users: everything.
    b.projects.setCurrentUser(null, { restrict: true })
    expect(b.projects.visibleProjects).toEqual([])
    await expect(b.projects.createProject('Nobody', 'aerial')).rejects.toMatchObject({ code: 'not-owned' })
    b.projects.setCurrentUser(null)
    expect(b.projects.visibleProjects).toHaveLength(2)
  })

  it('keeps the owner out of project files, and gives a second copy of a project its own folder', async () => {
    const source = await seed()
    source.projects.setCurrentUser('user-a', { restrict: true })
    source.projects.projects[0].userId = 'user-a'
    await source.projects.saveIndex()
    await source.images.save()
    const { blob } = await saveToDataset(source)
    const project = (await readZipIndex(blob)).find((e) => e.name === 'project.json')
    const written = JSON.parse(await (await zipEntryBlob(blob, project)).text())
    expect(written).not.toHaveProperty('userId')
    expect(written).not.toHaveProperty('dataset')

    const b = browser(source.root)
    b.projects.setCurrentUser('user-b', { restrict: true })
    await b.projects.loadIndex()
    const res = await b.projects.importDatasetProject(blob, { link: LINK })
    expect(res.id).not.toBe(source.id)
    expect(res.projectId).toBe(source.id)
    expect(b.projects.findDatasetProject(source.id)).toMatchObject({ id: res.id, userId: 'user-b' })
    // Saved from that copy, the file names the same project again.
    const plan = await b.projects.planDatasetSave(res.id)
    const info = await readProjectFileInfo((await plan.open()).blob)
    expect(info.dataset.projectId).toBe(source.id)
  })
})

describe('importing a project of a dataset into another', () => {
  it.each([
    ['the same dataset', 'quarry', 'f1/DJI_0001.JPG'],
    ['another dataset', 'pit', null],
  ])('of %s keeps the file names, the waiting marks and the right entries', async (_, ds, datasetPath) => {
    const source = await seed()
    const gcps = {
      crs: 'EPSG:32632',
      gcps: [{ id: 'g1', name: 'P1', x: 1, y: 2, z: 3, observations: [], pendingMarks: [{ id: 'm1', px: 4, py: 5 }] }],
    }
    gcps.gcps[0].pendingMarks[0].imageName = gcps.gcps[0].pendingMarks[0].sourceName = 'DJI_0001.JPG'
    await writeProjectSource(source.id, 'data/gcps.json', JSON.stringify(gcps))
    // The stand-in match document of the seed is none the merge can read.
    for (const file of ['matches/matches.json', 'matches/matches.json.g1.pairs.bin'])
      await opfs.removeProjectFile(source.id, file)
    const { projects, images } = source
    const target = await projects.createProject('Other', 'aerial', 'EPSG:32632')
    images.clearAll()
    projects.endSwitch()
    await projects.setDatasetLink(target, { org: 'acme', ds })

    await useProjectMerge().importProjectInto(source.id)

    const first = images.images.find((img) => img.name === 'f1_DJI_0001.JPG')
    expect(first.originalName).toBe('DJI_0001.JPG')
    expect(first.datasetPath ?? null).toBe(datasetPath)
    expect(first.hash ?? null).toBe(datasetPath && 'ha')
    expect(useGcpsStore().pendingMarks.map((m) => [m.gcpName, m.candidates.length])).toEqual([['P1', 2]])
    await flushPersistence()
    expect((await opfs.loadGcps(target)).gcps[0].pendingMarks).toHaveLength(1)
  })
})

// A project of another format is not opened, and no path writes into it before saying so.
describe('a project of another format', () => {
  const refused = { msg: { key: 'projectFormat.unknown' } }

  it.each([
    ['format 5', { formatVersion: 5, id: 'old-5', name: 'Old', images: [] }],
    ['no format and no ID', { name: 'Old', images: [] }],
  ])('in a folder of %s is listed, refused, and not written to', async (_, document) => {
    const folder = Object.assign(memoryDirectory('old'), { queryPermission: async () => 'granted' })
    const writable = await (await folder.getFileHandle('project.json', { create: true })).createWritable()
    await writable.write(JSON.stringify(document))
    await writable.close()
    const before = await treeOf(folder)
    const { projects } = browser()
    const { ok, id } = await projects.adoptFolderProject(folder)
    expect(ok).toBe(true)
    await projects.openPlan(id)
    await expect(projects.switchProject(id)).rejects.toMatchObject(refused)
    await projects.renameProject(id, 'Renamed')
    expect(await treeOf(folder)).toEqual(before)
  })

  it('puts no waiting replacement of another format in place', async () => {
    const { projects, root } = browser()
    const id = await projects.createProject('Quarry', 'aerial', 'EPSG:32632')
    projects.endSwitch()
    await projects.setDatasetLink(id, LINK)
    const staged = await stageProject(id)
    await staged.write('project.json', new Blob([JSON.stringify({ formatVersion: 5, id, images: [] })]))
    await staged.commit({ replace: true })
    const before = await projectTree(root, id)
    await expect(projects.openPlan(id)).rejects.toMatchObject(refused)
    expect(await projectTree(root, id)).toEqual(before)
  })

  it('is not merged into another, and not changed', async () => {
    const source = await seed()
    const old = { ...(await opfs.readProject(source.id)), formatVersion: 5 }
    await writeProjectSource(source.id, 'project.json', JSON.stringify(old))
    const { projects, images, root } = source
    await projects.createProject('Other', 'aerial', 'EPSG:32632')
    images.clearAll()
    projects.endSwitch()
    const before = await projectTree(root, source.id)
    expect(await useProjectMerge().importProjectInto(source.id)).toBeNull()
    expect(images.images).toEqual([])
    expect(await projectTree(root, source.id)).toEqual(before)
  })
})
