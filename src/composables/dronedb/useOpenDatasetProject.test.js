import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HUB_BUILD_NUMBER } from '../../core/dronedb/hubBuild.js'
import { FOLDER_OFFER_TUNING } from '../../core/tuning.js'
import { memoryDirectory, treeOf } from '../../stores/testOpfs.js'
import { useWorkflowsStore } from '../../stores/useWorkflowsStore.js'
import { datasetRoute, fileRoute, noAnswer } from '../../utils/dronedb/fakeRegistry.testutil.js'
import * as opfs from '../../utils/opfs.js'
import { flushPersistence } from '../../utils/persistence.js'
import { crc32, readZipIndex, zipEntryBlob, zipParts } from '../../utils/zip.js'
import { cancelOpen, createDatasetOriginals, openDatasetProject, openState } from './useOpenDatasetProject.js'
import { AT, SAVE_PATH, browser, datasetProject, openLocal, saveNow, saver } from './datasetBrowser.testutil.js'

vi.mock('../../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))

// The folders of folder projects: IndexedDB is a browser API.
const handles = new Map()
vi.mock('../../utils/handleStore.js', () => ({
  saveProjectHandle: async (id, handle) => void handles.set(id, handle),
  loadProjectHandle: async (id) => handles.get(id) ?? null,
  deleteProjectHandle: async (id) => void handles.delete(id),
}))

const LIMITS = { memBudgetGb: 16, maxPhotos: 100, maxGigapixels: 2, detail: null, meshQuality: 'low' }
const RECORD = { ...AT, project: SAVE_PATH, photos: [], limits: LIMITS }

let server
let original // the browser the project was saved from
let originalId

beforeEach(async () => {
  server = datasetRoute()
  original = browser({ server })
  originalId = await datasetProject(original)
  await saveNow(saver(original))
  server.log.length = 0
})

const open = (env, { record = RECORD, ...context } = {}) =>
  openDatasetProject(record, {
    droneDb: env.droneDb,
    openProject: (id) => openLocal(env, id),
    storage: async () => ({ free: null, capped: false }),
    confirm: vi.fn(async () => true),
    choose: vi.fn(async () => null),
    ...context,
  })

// The saved file with one JSON document changed.
async function rewrite(name, change) {
  const file = new Blob([server.files.get(SAVE_PATH)])
  const entries = []
  for (const entry of await readZipIndex(file)) {
    let data = new Uint8Array(await (await zipEntryBlob(file, entry)).arrayBuffer())
    if (entry.name === name)
      data = new TextEncoder().encode(JSON.stringify(change(JSON.parse(new TextDecoder().decode(data)))))
    entries.push({ name: entry.name, data })
  }
  const parts = await zipParts(entries.map((e) => ({ ...e, crc: crc32(e.data) })))
  server.put(SAVE_PATH, new Uint8Array(await new Blob(parts).arrayBuffer()))
}

describe('opening a project of a dataset', () => {
  it('makes the project on another computer, then fetches its photos', async () => {
    const env = browser({ server })
    // The application adds documents of its own as it opens a project.
    const result = await open(env, {
      openProject: async (id) => {
        await openLocal(env, id)
        await useWorkflowsStore().restore({ projectId: id })
        return true
      },
    })
    expect(result).toEqual({ ok: true, id: originalId })
    expect(env.projects.currentProject.dataset).toMatchObject({ ...AT, path: SAVE_PATH, conflict: false })
    expect(env.projects.stateOf(originalId)).toBe('saved')
    expect(env.images.images.map((i) => i.sourceMissing)).toEqual([true, true])

    const originals = createDatasetOriginals(env)
    await originals.run(originalId)
    expect(env.images.images.map((i) => i.sourceMissing)).toEqual([false, false])
    expect(originals.state.problems).toEqual([])
    await env.projects.refreshRevision(originalId)
    expect(env.projects.stateOf(originalId)).toBe('saved')
  })

  it('names a photo that is missing or changed, and goes on with the rest at the next open', async () => {
    server.put('f1/a.jpg', 'another picture')
    server.files.delete('f1/b.jpg')
    const env = browser({ server })
    await open(env)
    const originals = createDatasetOriginals(env)
    await originals.run(originalId)
    expect(originals.state.problems.map((p) => [p.path, p.reason])).toEqual([
      ['f1/a.jpg', 'changed'],
      ['f1/b.jpg', 'missing'],
    ])
    expect(env.images.images.map((i) => i.sourceMissing)).toEqual([true, true])

    server.put('f1/b.jpg', 'photo b.jpg')
    originals.leave(originalId)
    await openLocal(env, originalId)
    await originals.run(originalId)
    expect(env.images.images.map((i) => i.sourceMissing)).toEqual([true, false])
  })

  it('goes on with a photo cut short at the next open', async () => {
    const env = browser({ server })
    await open(env)
    const { route } = server
    const cut = { 'f1/a.jpg': 4 }
    const ranges = []
    server.route = (call) => {
      if (!call.url.includes('/download/f1/a.jpg')) return route(call)
      ranges.push(call.headers.get('Range'))
      return fileRoute(Object.fromEntries(server.files), { cut })(call)
    }
    const first = createDatasetOriginals(env)
    await first.run(originalId)
    expect(first.state.problems.map((p) => [p.path, p.reason])).toEqual([['f1/a.jpg', 'failed']])

    await openLocal(env, originalId)
    await createDatasetOriginals(env).run(originalId)
    expect(ranges).toEqual([null, 'bytes=4-'])
    const { uuid } = env.images.images[0]
    expect(await (await opfs.getProjectFile(originalId, `images/${uuid}`)).text()).toBe('photo a.jpg')
    // The downloaded copies are gone.
    expect(env.storage.sinks.size).toBe(0)
  })

  it('shows that it waits for a server that is away, and stops at once when cancelled', async () => {
    const env = browser({ server })
    const { route } = server
    // The size is told, the content is not.
    server.route = (call) => ([null, 'bytes=0-0'].includes(call.headers.get('Range')) ? route(call) : noAnswer())
    const result = open(env)
    await vi.waitFor(() => expect(openState.waiting).toBe(true))

    cancelOpen()
    // Sooner than the first wait is over.
    await vi.waitFor(() => expect(openState.phase).toBeNull(), { timeout: 500 })
    expect(await result).toMatchObject({ ok: false, reason: expect.stringMatching(/cancelled/) })
    expect(openState.waiting).toBe(false)
    expect(env.projects.projects).toEqual([])
  })

  it('counts the empty workflow of a project opened from the list as no change', async () => {
    const workflows = useWorkflowsStore()
    const state = async () => {
      await flushPersistence()
      await original.projects.refreshRevision(originalId)
      return original.projects.stateOf(originalId)
    }
    expect(await opfs.loadWorkflows(originalId)).toBeNull()
    await workflows.restore({ projectId: originalId })
    expect(await state()).toBe('saved')
    expect((await opfs.loadWorkflows(originalId)).workflows).toHaveLength(1)

    workflows.updateWorkflow(workflows.activeId, { name: 'Mine' })
    expect(await state()).toBe('changed')
  })

  it('opens an unchanged local copy without a download', async () => {
    const imported = vi.spyOn(original.projects, 'importDatasetProject')
    const choose = vi.fn()
    expect(await open(original, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose).not.toHaveBeenCalled()
    expect(imported).not.toHaveBeenCalled()
    expect(original.images.images.map((i) => !!i.sourceMissing)).toEqual([false, false])
  })

  it.each([
    [null, false, 'Quarry local'],
    ['confirm', true, 'Quarry local'],
    ['alt', true, 'Quarry'],
  ])('asks about a local copy with changes and follows the answer %s', async (answer, ok, name) => {
    await original.projects.renameProject(originalId, 'Quarry local')
    const choose = vi.fn(async () => answer)
    const result = await open(original, { choose })
    expect(choose).toHaveBeenCalledOnce()
    expect(result.ok).toBe(ok)
    expect(original.projects.projects.find((p) => p.id === originalId).name).toBe(name)
    if (answer) expect(original.projects.stateOf(originalId)).toBe(answer === 'alt' ? 'saved' : 'changed')
  })

  it('tells when the local copy last changed, which is not when it was last opened', async () => {
    const entry = () => original.projects.projects.find((p) => p.id === originalId)
    await opfs.writeProjectFile(originalId, 'data/gcps.json', '{"gcps":[{"id":"mine"}]}')
    const written = new Date((await opfs.getProjectFile(originalId, 'data/gcps.json')).lastModified)
    entry().lastModified = new Date(0).toISOString()
    const choose = vi.fn(async () => null)
    await open(original, { choose })
    expect(choose.mock.calls[0][0].message).toContain(`Local copy: ${written.toLocaleString()}.`)
  })

  describe('that another tab has open', () => {
    // The locks of the browser: `others` are those of other tabs.
    let others
    beforeEach(async () => {
      others = new Set([`websfm:project-session:${originalId}`])
      navigator.locks = {
        query: async () => ({ held: [...others].map((name) => ({ name })) }),
        request: async (name, options, work) => (work ?? options)(others.has(name) ? null : { name }),
      }
      original.projects.projects.find((p) => p.id === originalId).name = 'Quarry local'
      await opfs.writeProjectFile(originalId, 'data/gcps.json', '{"gcps":[{"id":"mine"}]}')
      vi.spyOn(original.projects, 'importDatasetProject')
    })

    it('says so before any other question, and changes nothing when the user gives up', async () => {
      const before = await treeOf(original.root)
      const choose = vi.fn()
      const confirm = vi.fn(async () => false)
      const result = await open(original, { choose, confirm })
      expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/cancelled/) })
      expect(confirm).toHaveBeenCalledOnce()
      expect(confirm.mock.calls[0][0].message).toContain('“Quarry local” is open in another tab')
      expect(choose).not.toHaveBeenCalled()
      expect(await treeOf(original.root)).toEqual(before)
    })

    it('goes on once it is closed there, and asks again when it was opened meanwhile', async () => {
      const lock = [...others][0]
      const asked = []
      const confirm = vi.fn(async () => {
        asked.push('closed')
        others.clear()
        return true
      })
      const choose = vi.fn(async () => {
        asked.push('choice')
        others.add(lock)
        return 'alt'
      })
      const imported = original.projects.importDatasetProject
      imported.mockImplementation(async () => {
        asked.push('import')
        throw new Error('far enough')
      })
      await open(original, { choose, confirm })
      expect(asked).toEqual(['closed', 'choice', 'closed', 'import'])
    })
  })

  it('takes the dataset copy without a question when the browser cleared the files of the local one', async () => {
    await opfs.deleteProject(originalId)
    const choose = vi.fn()
    expect(await open(original, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose).not.toHaveBeenCalled()
    expect(original.projects.stateOf(originalId)).toBe('saved')
  })

  it('takes the place of the file from the launch, not from the file', async () => {
    const moved = 'elsewhere/copy.websfm'
    server.put(moved, server.files.get(SAVE_PATH))
    const env = browser({ server })
    await open(env, { record: { ...RECORD, project: moved } })
    expect(env.projects.currentProject.dataset.path).toBe(moved)
  })

  it.each([
    [
      'a newer version',
      () => rewrite('data/dronedb.json', (d) => ({ ...d, hubBuild: HUB_BUILD_NUMBER + 1 })),
      {},
      /newer version/,
    ],
    ['no room in the browser', () => {}, { storage: async () => ({ free: 10, capped: false }) }, /browser storage/],
    [
      'a warning the user does not accept',
      () => {},
      { record: { ...RECORD, limits: { ...LIMITS, maxPhotos: 1 } }, confirm: async () => false },
      /cancelled/,
    ],
    ['a file that is gone', () => server.files.delete(SAVE_PATH), {}, /no longer in the dataset/],
  ])('downloads nothing for %s', async (_, arrange, context, reason) => {
    await arrange()
    const env = browser({ server })
    const result = await open(env, context)
    expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(reason) })
    expect(env.projects.projects).toEqual([])
  })

  describe('of a project in a folder', () => {
    afterEach(() => opfs.clearProjectRoot(originalId))

    it('names the file of the user that stops the replacement', async () => {
      const [{ uuid }] = original.images.images
      let folder = original.root
      for (const name of ['websfm', 'projects', originalId]) folder = await folder.getDirectoryHandle(name)
      opfs.setProjectRoot(originalId, folder)
      // The folder keeps a file with the name of a photo that the project has no more.
      await opfs.updateProject(originalId, (data) => ({ ...data, images: data.images.filter((r) => r.uuid !== uuid) }))

      const result = await open(original, { choose: async () => 'alt' })
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(`"images/${uuid}"`) })
    })
  })

  it('warns about a project over the limits, and opens it when the user says so', async () => {
    const confirm = vi.fn(async () => true)
    const env = browser({ server })
    const result = await open(env, { record: { ...RECORD, limits: { ...LIMITS, maxPhotos: 1 } }, confirm })
    expect(confirm).toHaveBeenCalledOnce()
    expect(result.ok).toBe(true)
  })
})

// A folder on the disk, as the browser hands it out: `permission` until the user allows it.
function diskFolder(name, permission = 'granted') {
  const folder = Object.assign(memoryDirectory(name), {
    permission,
    queryPermission: async () => folder.permission,
    requestPermission: async () => (folder.permission = 'granted'),
  })
  return folder
}

describe('opening a project of a dataset whose local copy is in a folder', () => {
  let folder
  let tab // a new tab of the browser of `original`, which has connected no folder
  let choose

  beforeEach(async () => {
    folder = diskFolder('survey')
    expect(await original.projects.moveProjectToFolder(originalId, folder)).toMatchObject({ ok: true })
    opfs.clearProjectRoot(originalId)
    tab = browser({ server, root: original.root })
    await tab.projects.loadIndex()
    vi.spyOn(tab.projects, 'importDatasetProject')
    choose = vi.fn(async () => 'confirm')
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    opfs.clearProjectRoot(originalId)
  })
  const entry = () => tab.projects.projects.find((p) => p.id === originalId)

  it.each([
    ['granted', 0],
    ['prompt', 1],
  ])('opens it unchanged, without a download, when the permission is %s', async (permission, questions) => {
    folder.permission = permission
    expect(await open(tab, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose).toHaveBeenCalledTimes(questions)
    expect(tab.projects.importDatasetProject).not.toHaveBeenCalled()
    expect(tab.projects.stateOf(originalId)).toBe('saved')
  })

  it('keeps what it knows of the copy when the user does not connect the folder', async () => {
    folder.permission = 'prompt'
    const before = JSON.parse(JSON.stringify(entry()))
    choose.mockResolvedValue(null)
    expect(await open(tab, { choose })).toMatchObject({ ok: false, reason: expect.stringMatching(/cancelled/) })
    expect(entry()).toEqual(before)
  })

  it('asks for the folder again when it moved', async () => {
    const moved = diskFolder('moved')
    await opfs.copyTree(folder, moved)
    folder.children.clear()
    vi.stubGlobal('showDirectoryPicker', async () => moved)
    expect(await open(tab, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose.mock.calls[0][0].message).toContain('moved, renamed or removed')
    expect(entry().folderName).toBe('moved')
  })

  it('takes the dataset copy when the user deleted the folder', async () => {
    folder.children.clear()
    choose.mockResolvedValue(null).mockResolvedValueOnce('alt')
    expect(await open(tab, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose).toHaveBeenCalledOnce()
    expect(tab.projects.projects.filter((p) => p.id === originalId)).toHaveLength(1)
    expect(entry().folderName).toBeUndefined()
    expect(tab.projects.stateOf(originalId)).toBe('saved')
    expect(folder.children.size).toBe(0)
  })

  it.each([
    ['the browser', false],
    ['another folder', true],
  ])('leaves a folder that comes back alone while the copy in %s is in the list', async (_, inFolder) => {
    const away = diskFolder('survey')
    await opfs.copyTree(folder, away)
    folder.children.clear()
    choose.mockResolvedValue(null).mockResolvedValueOnce('alt')
    const second = diskFolder('second')
    vi.stubGlobal('showDirectoryPicker', async () => second)
    const { photosGiB } = FOLDER_OFFER_TUNING
    if (inFolder) FOLDER_OFFER_TUNING.photosGiB = 0
    expect((await open(tab, { choose })).ok).toBe(true)
    FOLDER_OFFER_TUNING.photosGiB = photosGiB
    const before = JSON.parse(JSON.stringify(entry()))
    expect(before.folderName).toBe(inFolder ? 'second' : undefined)
    const files = await treeOf(away)
    expect(await tab.projects.adoptFolderProject(away)).toMatchObject({ ok: false })
    expect(entry()).toEqual(before)
    expect(await treeOf(away)).toEqual(files)
    // With the other copy off the list, the folder opens again.
    await tab.projects.deleteProjectById(originalId)
    expect(await tab.projects.adoptFolderProject(away)).toEqual({ ok: true, id: originalId })
  })

  it('takes the dataset copy on a second try when the first one failed', async () => {
    folder.children.clear()
    choose.mockResolvedValue(null).mockResolvedValueOnce('alt')
    tab.projects.importDatasetProject.mockRejectedValueOnce(new Error('disk full'))
    expect(await open(tab, { choose })).toMatchObject({ ok: false, reason: 'disk full' })
    expect(await open(tab, { choose })).toEqual({ ok: true, id: originalId })
    expect(choose).toHaveBeenCalledOnce()
  })

  it('keeps the entry of a deleted folder when the user gives up later', async () => {
    folder.children.clear()
    choose.mockResolvedValue(null).mockResolvedValueOnce('alt')
    const full = async () => ({ free: 10, capped: false })
    expect(await open(tab, { choose, storage: full, confirm: async () => false })).toMatchObject({ ok: false })
    expect(entry().folderName).toBe('survey')
  })

  it.each([
    ['connected', (projects) => projects.reconnectProjectFolder(originalId)],
    ['chosen', (projects) => projects.relinkProjectFolder(originalId, folder)],
  ])('is reached when its replacement stopped before the end and it is %s again', async (_, reach) => {
    await open(tab, { choose })
    const { removeEntry } = folder
    folder.removeEntry = async (name, options) => {
      await removeEntry.call(folder, name, options)
      if (name === 'project.json') throw new Error('the tab closed')
    }
    const file = new Blob([server.files.get(SAVE_PATH)])
    const link = { ...AT, path: SAVE_PATH, hash: 'h2' }
    await expect(tab.projects.importDatasetProject(file, { link, replace: true })).rejects.toThrow('the tab closed')
    folder.removeEntry = removeEntry
    expect(folder.children.has('project.json')).toBe(false)

    opfs.clearProjectRoot(originalId)
    folder.permission = 'prompt'
    const later = browser({ server, root: original.root })
    await later.projects.loadIndex()
    expect((await later.projects.openPlan(originalId)).action).toBe('reconnect')
    expect(await reach(later.projects)).toEqual({ ok: true })
    folder.permission = 'granted'
    expect((await later.projects.openPlan(originalId)).action).toBe('open')
    expect(await opfs.readProject(originalId)).toMatchObject({ id: originalId, name: 'Quarry' })
    expect(Object.keys(await treeOf(folder)).some((p) => p.startsWith('.websfm-incoming'))).toBe(false)
  })

  it('does not need the storage of the browser to replace it', async () => {
    await open(tab, { choose })
    server.put(SAVE_PATH, server.files.get(SAVE_PATH))
    await tab.projects.renameProject(originalId, 'Quarry local')
    choose.mockResolvedValue('alt')
    const result = await open(tab, { choose, storage: async () => ({ free: 10, capped: false }) })
    expect(result).toEqual({ ok: true, id: originalId })
    expect(entry().name).toBe('Quarry')
  })
})

describe('where a project of a dataset is kept', () => {
  const { photosGiB } = FOLDER_OFFER_TUNING
  afterEach(() => {
    vi.unstubAllGlobals()
    opfs.clearProjectRoot(originalId)
    FOLDER_OFFER_TUNING.photosGiB = photosGiB
  })
  const FULL = { storage: async () => ({ free: 10, capped: false }) }

  it.each([
    ['a large project', {}, 0, true, true],
    ['a large project the user keeps in the browser', {}, 0, false, true],
    ['a project the browser has no room for', FULL, photosGiB, true, true],
    ['one the browser has no room for and no folder', FULL, photosGiB, false, false],
  ])('is asked before the download: %s', async (_, context, offerFrom, answer, ok) => {
    FOLDER_OFFER_TUNING.photosGiB = offerFrom
    const folder = diskFolder('survey')
    vi.stubGlobal('showDirectoryPicker', async () => folder)
    const env = browser({ server })
    const downloads = vi.spyOn(env.projects, 'importDatasetProject')
    const confirm = vi.fn(async () => {
      expect(downloads).not.toHaveBeenCalled()
      return answer
    })
    expect((await open(env, { ...context, confirm })).ok).toBe(ok)
    expect(confirm).toHaveBeenCalledOnce()
    const [project] = env.projects.projects
    expect(project?.folderName).toBe(ok && answer ? 'survey' : undefined)
    expect('project.json' in (await treeOf(folder))).toBe(answer)
  })

  it('asks before it unpacks among other files, and takes another folder', async () => {
    FOLDER_OFFER_TUNING.photosGiB = 0
    const [used, empty] = [diskFolder('used'), diskFolder('empty')]
    await opfs.writeFileAt(used, 'notes.txt', 'mine')
    const picks = [used, empty]
    vi.stubGlobal('showDirectoryPicker', async () => picks.shift())
    const env = browser({ server })
    const answers = [true, false, true]
    expect((await open(env, { confirm: async () => answers.shift() })).ok).toBe(true)
    expect(await treeOf(used)).toEqual({ 'notes.txt': 'mine' })
    expect(env.projects.projects[0].folderName).toBe('empty')
  })
})
