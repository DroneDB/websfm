import { effectScope } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { datasetRoute, json } from '../../utils/dronedb/fakeRegistry.testutil.js'
import { hasUnsavedChanges } from '../../utils/dronedb/launchRules.js'
import { flushPersistence } from '../../utils/persistence.js'
import * as opfs from '../../utils/opfs.js'
import { readZipIndex } from '../../utils/zip.js'
import { SAVE_PATH, browser, datasetProject, openLocal, saveNow, saver } from './datasetBrowser.testutil.js'
import { useRevisionTracking } from './useRevisionTracking.js'

vi.mock('../../workers/thumbnailClient.js', () => ({ makeThumbnail: vi.fn(async () => ({ blob: new Blob(['t']) })) }))

const committed = (server) => server.log.filter((name) => name === 'commit').length
const photosIn = async (server, path) =>
  (await readZipIndex(new Blob([server.files.get(path)])))
    .map((e) => e.name)
    .filter((n) => n.startsWith('images/') && n !== 'images/index.csv')

let env
let id
// What every commit was sent with.
let commits

beforeEach(async () => {
  commits = []
  const server = datasetRoute({
    intercept: (call) => {
      if (call.name === 'commit') commits.push(Object.fromEntries(call.body ?? []))
      return env.answer?.(call)
    },
  })
  env = browser({ server })
  id = await datasetProject(env)
})

const state = () => env.projects.stateOf(id)
const savedHash = () => env.projects.currentProject.dataset.savedHash

async function rename(text) {
  await env.projects.renameProject(id, text)
  await env.projects.refreshRevision(id)
}

describe('saving to the dataset', () => {
  it('writes the file, then replaces it without a question once the project changed', async () => {
    const save = saver(env)
    expect((await saveNow(save)).phase).toBe('done')
    expect(state()).toBe('saved')
    expect(commits.at(-1)).toEqual({})
    const first = savedHash()
    expect((await env.server.entry(SAVE_PATH)).hash).toBe(first)
    expect(await photosIn(env.server, SAVE_PATH)).toEqual([])

    await rename('Quarry north')
    expect(state()).toBe('changed')
    expect((await saveNow(save)).phase).toBe('done')
    expect(commits.at(-1)).toEqual({ overwrite: 'true', expectedHash: first })
    expect(state()).toBe('saved')
  })

  it('puts a photo that changed in the dataset into the file', async () => {
    env.server.put('f1/a.jpg', 'another picture')
    await saveNow(saver(env))
    expect(await photosIn(env.server, SAVE_PATH)).toEqual([`images/${env.images.images[0].uuid}`])
  })

  it('does not upload over a file someone changed since the last save, and offers a new name only', async () => {
    const save = saver(env)
    await saveNow(save)
    env.server.put(SAVE_PATH, 'the work of someone else')
    env.server.log.length = 0

    expect((await saveNow(save)).phase).toBe('conflict')
    expect(env.server.log).toEqual([])
    expect(state()).toBe('conflict')

    await save.useNewName()
    expect(save.state).toMatchObject({ phase: 'form', name: 'Quarry (2).websfm' })
    save.setName('Quarry.websfm')
    await save.save()
    expect(save.state.problem).toBe('nameTaken')

    save.setName('Quarry (2).websfm')
    await save.save()
    expect(save.state.phase).toBe('done')
    expect(env.server.text(SAVE_PATH)).toBe('the work of someone else')
    expect(state()).toBe('saved')
    expect(env.projects.currentProject.dataset.path).toBe('local_processing/Quarry/Quarry (2).websfm')
  })

  it.each([
    ['nothing is there', null, 'done'],
    ['another file takes the name during the upload', 'taken meanwhile', 'question'],
  ])('writes a project whose file is gone again, replacing nothing: %s', async (_, meanwhile, phase) => {
    const save = saver(env)
    await saveNow(save)
    env.server.files.delete(SAVE_PATH)

    expect((await saveNow(save)).phase).toBe('missing')
    env.answer = (call) => {
      if (call.name === 'commit' && meanwhile) env.server.put(SAVE_PATH, meanwhile)
    }
    await save.saveMissing()
    expect(commits.at(-1)).toEqual({})
    expect(save.state.phase).toBe(phase)
    if (meanwhile) expect(env.server.text(SAVE_PATH)).toBe(meanwhile)
    else expect(state()).toBe('saved')
  })

  it('replaces, on a first save, the file that was there when the user chose to', async () => {
    env.server.put(SAVE_PATH, 'an older file')
    const save = saver(env)
    expect((await saveNow(save)).phase).toBe('question')
    expect(save.state.existing).toEqual([SAVE_PATH])
    expect(env.server.log).toEqual([])

    env.server.put(SAVE_PATH, 'changed while the question was open')
    const answered = (await env.server.entry(SAVE_PATH)).hash
    await save.replace()
    expect(commits.at(-1)).toEqual({ overwrite: 'true', expectedHash: answered })
    expect(save.state.phase).toBe('done')
    expect(state()).toBe('saved')
  })

  it('reports a conflict when the file changes before the commit, and removes the chunks', async () => {
    env.server.put(SAVE_PATH, 'an older file')
    const save = saver(env)
    await saveNow(save)
    env.answer = (call) => {
      if (call.name === 'commit') env.server.put(SAVE_PATH, 'written during the upload')
    }
    await save.replace()
    expect(save.state.phase).toBe('conflict')
    expect(state()).toBe('conflict')
    expect(env.server.text(SAVE_PATH)).toBe('written during the upload')
    expect(env.server.sessions.size).toBe(0)
  })

  it('keeps the local project and shows what the server says when the storage is full', async () => {
    env.answer = (call) => (call.name === 'chunk' ? json(507, { detail: 'Storage quota exceeded' }) : undefined)
    const save = saver(env)
    await saveNow(save)
    expect(save.state).toMatchObject({ phase: 'failed', error: expect.stringContaining('Storage quota exceeded') })
    expect(state()).toBe('notSaved')
    expect(env.projects.currentProject.name).toBe('Quarry')
  })

  it('writes gcp_list.txt beside the file, and asks about one that is there', async () => {
    env.gcps.gcps.push({
      id: 'g1',
      name: 'P1',
      x: 1,
      y: 2,
      z: 3,
      observations: [{ imageId: env.images.images[0].id, px: 10, py: 20 }],
    })
    env.server.put('local_processing/Quarry/gcp_list.txt', 'old list')
    const save = saver(env)
    await save.open()
    expect(save.state.gcp).toMatchObject({ points: 1, marks: 1 })
    save.state.writeGcp = true
    await save.save()
    expect(save.state).toMatchObject({ phase: 'question', existing: ['local_processing/Quarry/gcp_list.txt'] })
    await save.replace()
    expect(save.state.phase).toBe('done')
    expect(env.server.text('local_processing/Quarry/gcp_list.txt')).toContain('a.jpg')
    expect(committed(env.server)).toBe(2)
  })

  it.each([
    ['has the size of this save', (bytes) => bytes, 'unconfirmed', 'changed'],
    ['is another one', () => 'the work of someone else', 'conflict', 'conflict'],
  ])('never claims a save when a commit got no answer and the file %s', async (_, held, phase, after) => {
    const save = saver(env)
    await saveNow(save)
    const before = savedHash()
    await rename('Quarry north')
    env.droneDb.uploader = {
      upload: ({ path, source }) => ({
        run: async () => {
          env.server.put(path, held(new Uint8Array(await source.arrayBuffer())))
          return { ok: false, reason: 'changed', outcomeUnknown: true, retryable: false }
        },
        discard: async () => {},
      }),
    }
    await saveNow(save)
    expect(save.state.phase).toBe(phase)
    expect(state()).toBe(after)
    expect(savedHash()).toBe(before)
  })

  it('does not start again by itself when the file cannot be read', async () => {
    let runs = 0
    env.droneDb.uploader = {
      upload: () => ({
        run: async () => (runs++, { ok: false, reason: 'sourceUnreadable', message: 'out of memory' }),
        discard: async () => {},
      }),
    }
    const save = saver(env)
    await saveNow(save)
    expect(runs).toBe(1)
    expect(save.state.phase).toBe('failed')
    expect(save.state.error).toContain('out of memory')
  })

  // The uploader asks `verify` whether the files are still the planned ones.
  it.each([
    [1, 'done'],
    [2, 'failed'],
  ])('starts once again by itself when a file changes during the upload (%i times: %s)', async (changes, phase) => {
    const real = env.droneDb.uploader
    let left = changes
    const asked = []
    env.droneDb.uploader = {
      upload(options) {
        asked.push(typeof options.verify)
        if (left-- <= 0) return real.upload(options)
        return {
          run: async () => ({ ok: false, reason: 'sourceChanged', retryable: false, cause: new Error('it changed') }),
          discard: async () => {},
        }
      },
    }
    const save = saver(env)
    await saveNow(save)
    expect(save.state.phase).toBe(phase)
    expect(asked).toEqual(['function', 'function'])
    if (phase === 'failed') expect(save.state.error).toBe('it changed')
  })

  it.each([
    [
      { owner: 'u1', storage: { total: 100, used: 40 } },
      { known: true, free: 60 },
    ],
    [{ owner: 'someone else' }, { known: false }],
  ])('shows the free storage only of an organization the user owns (%#)', async (account, quota) => {
    env = browser({ server: datasetRoute(account) })
    id = await datasetProject(env)
    const save = saver(env)
    await save.open()
    expect(save.state.quota).toEqual(quota)
    expect(save.state.sizes.withDepthmaps).toBeGreaterThanOrEqual(save.state.sizes.withoutDepthmaps)
  })
})

describe('a sign-out with the project open', () => {
  const signIn = (projects, user) => projects.setCurrentUser(user, { restrict: true })

  beforeEach(async () => {
    env = browser({ server: env.server })
    signIn(env.projects, 'u1')
    id = await datasetProject(env)
    await saveNow(saver(env))
    await rename('Quarry north')
    commits = []
  })

  it('during the commit does not make the next save a conflict with the own file', async () => {
    env.answer = (call) => {
      if (call.name === 'commit') signIn(env.projects, null)
    }
    const save = saver(env)
    expect((await saveNow(save)).phase).toBe('done')
    env.answer = null

    // The page is closed before anyone signs in again.
    await flushPersistence()
    env = Object.assign(browser({ server: env.server, root: env.root }), { answer: null })
    signIn(env.projects, 'u1')
    await env.projects.loadIndex()
    await openLocal(env, id)
    expect(state()).toBe('saved')
    await rename('Quarry south')
    expect((await saveNow(saver(env))).phase).toBe('done')
    expect(commits).toHaveLength(2)
  })

  it('does not send the file again when only noting the save failed', async () => {
    const save = saver(env)
    const markSaved = vi.spyOn(env.projects, 'markSaved').mockRejectedValueOnce(new Error('the disk is full'))
    expect((await saveNow(save)).phase).toBe('failed')
    await save.retryFailed()
    expect(save.state.phase).toBe('done')
    expect(markSaved).toHaveBeenCalledTimes(2)
    expect(commits).toHaveLength(1)
    expect(state()).toBe('saved')
  })

  it('counts what a run changes until the user is back', async () => {
    await saveNow(saver(env))
    const scope = effectScope()
    scope.run(() => useRevisionTracking({ busy: () => false }))
    signIn(env.projects, null)
    env.images.setImageNote(env.images.images[0].id, 'written by a run')
    await flushPersistence()
    await vi.waitFor(() => expect(hasUnsavedChanges(env.projects.currentProject)).toBe(true))
    signIn(env.projects, 'u1')
    await vi.waitFor(async () => {
      const { projects } = await opfs.readIndex()
      expect(hasUnsavedChanges(projects.find((p) => p.id === id))).toBe(true)
    })
    scope.stop()
  })
})
