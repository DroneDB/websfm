import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HUB_BUILD_NUMBER } from '../../core/dronedb/hubBuild.js'
import { ProjectFileError } from '../../core/io/projectArchive.js'
import { datasetRoute } from '../../utils/dronedb/fakeRegistry.testutil.js'
import { writeProjectSource } from '../../utils/opfs/projects.js'
import { crc32, readZipIndex, zipEntryBlob, zipParts } from '../../utils/zip.js'
import { createDatasetOriginals, openDatasetProject } from './useOpenDatasetProject.js'
import { AT, SAVE_PATH, browser, datasetProject, openLocal, saveNow, saver } from './datasetBrowser.testutil.js'

vi.mock('../../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))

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
        await writeProjectSource(id, 'data/workflows.json', '{"workflows":[]}')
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

  it('names the file of the user that stops the replacement of a folder project', async () => {
    const env = browser({ server })
    vi.spyOn(env.projects, 'importDatasetProject').mockRejectedValue(
      new ProjectFileError('occupied', 'the folder holds a file "images/own notes.txt" that is not part of it'),
    )
    const result = await open(env)
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('"images/own notes.txt"') })
  })

  it('warns about a project over the limits, and opens it when the user says so', async () => {
    const confirm = vi.fn(async () => true)
    const env = browser({ server })
    const result = await open(env, { record: { ...RECORD, limits: { ...LIMITS, maxPhotos: 1 } }, confirm })
    expect(confirm).toHaveBeenCalledOnce()
    expect(result.ok).toBe(true)
  })
})
