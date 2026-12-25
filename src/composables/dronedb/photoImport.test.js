// The photos of a dataset into a project, against a fake Registry, a memory folder and a
// stand-in for the project's photo list.
import { describe, it, expect, vi } from 'vitest'
import { bytes, fakeApi, json, memorySink, noAnswer } from '../../utils/dronedb/fakeRegistry.testutil.js'
import { createPhotoImport, pendingList } from './photoImport.js'

const PROJECT = 'p1'
const content = { 'f/a.jpg': bytes(10, 1), 'f/b.jpg': bytes(20, 2), 'g/a.jpg': bytes(30, 3) }
const record = (gcpFile = null) => ({
  org: 'acme',
  ds: 'quarry',
  gcpFile,
  photos: Object.entries(content).map(([path, data]) => ({ path, hash: `h-${path}`, size: data.length })),
})

// The list and the downloaded files, as utils/dronedb/pendingPhotos.js keeps them.
function memoryFolder(list) {
  const files = new Map()
  const sinks = new Map()
  let saved = list && structuredClone(list)
  const sinkOf = (name) => {
    if (!sinks.has(name)) sinks.set(name, memorySink())
    return sinks.get(name)
  }
  return {
    files,
    sinks,
    get list() {
      return saved
    },
    read: async () => saved && structuredClone(saved),
    write: async (_, next) => {
      saved = structuredClone(next)
    },
    sink: (_, name) => sinkOf(name),
    file: async (_, name) => new File([sinkOf(name).data], name),
    remove: async (_, name) => void sinks.delete(name),
    clear: async () => {
      saved = null
      sinks.clear()
    },
  }
}

function setup({ list = pendingList(record()), fail = {}, unsaved = [], gcpText = 'EPSG:4326', hold = null } = {}) {
  const storage = memoryFolder(list)
  const requests = []
  const { api } = fakeApi((call) => {
    const path = decodeURIComponent(call.url.split('/download/')[1])
    requests.push(path)
    if (fail[path]-- > 0) return noAnswer()
    if (path.endsWith('.txt') && hold) return hold(call)
    if (path.endsWith('.txt')) return new Response(gcpText)
    return content[path] ? new Response(content[path]) : json(404, { error: 'gone' })
  })
  const records = new Map()
  const stored = new Map()
  const added = []
  const library = {
    current: () => PROJECT,
    photos: () => new Map(records),
    storedSize: async (_, uuid) => stored.get(uuid) ?? null,
    async add(files, datasetPhotos) {
      const group = [...datasetPhotos.values()]
      added.push(group.map((p) => p.name))
      for (const [file, { path }] of datasetPhotos) {
        const uuid = `u${records.size}-${path}`
        records.set(path, { id: uuid, uuid, hasMeta: true })
        // A write that failed (a full disk) leaves a record without its original.
        if (!unsaved.includes(path)) stored.set(uuid, file.size)
      }
    },
    remove: vi.fn((id) => {
      for (const [path, r] of records) if (r.id === id) records.delete(path)
    }),
  }
  const importGcps = vi.fn(async () => {})
  const photoImport = createPhotoImport({ api, storage, library, importGcps, group: { photos: 2, bytes: 1e9 } })
  return { photoImport, storage, library, requests, records, stored, added, importGcps }
}

describe('the photos of a dataset', () => {
  it('are imported in groups, under their project names, then the GCP list, and nothing is left', async () => {
    const { photoImport, storage, added, importGcps, requests } = setup({
      list: pendingList(record('f/gcp_list.txt')),
    })

    expect(await photoImport.run(PROJECT)).toBe('done')

    expect(added).toEqual([['f_a.jpg', 'b.jpg'], ['g_a.jpg']])
    expect(importGcps).toHaveBeenCalledWith({ name: 'gcp_list.txt', text: 'EPSG:4326' })
    expect(requests.at(-1)).toBe('f/gcp_list.txt')
    expect(storage.list).toBeNull()
    expect(photoImport.state).toMatchObject({ phase: 'idle', done: 3, total: 3, bytes: 60, totalBytes: 60 })
  })

  it('keeps what arrived when a file fails, and Retry asks for the missing ones only', async () => {
    const { photoImport, storage, requests, added } = setup({ fail: { 'f/b.jpg': 1 } })

    expect(await photoImport.run(PROJECT)).toBe('failed')
    expect(photoImport.state.failures.map((f) => f.path)).toEqual(['f/b.jpg'])
    expect(added).toEqual([])

    expect(await photoImport.run(PROJECT)).toBe('done')
    expect(requests.filter((p) => p === 'f/a.jpg')).toHaveLength(1)
    expect(requests.filter((p) => p === 'f/b.jpg')).toHaveLength(2)
    expect(storage.list).toBeNull()
  })

  it('goes on without the files the user gives up on', async () => {
    const list = pendingList({ ...record(), photos: [...record().photos, { path: 'f/gone.jpg', hash: 'h', size: 5 }] })
    const { photoImport, added } = setup({ list })

    expect(await photoImport.run(PROJECT)).toBe('failed')
    expect(await photoImport.skipFailed()).toBe('done')

    expect(added.flat()).toHaveLength(3)
    expect(photoImport.state).toMatchObject({ done: 3, total: 3 })
  })

  it('keeps the downloaded file of a photo the project could not save', async () => {
    const unsaved = ['f/b.jpg']
    const { photoImport, storage, records, requests } = setup({ unsaved })

    expect(await photoImport.run(PROJECT)).toBe('failed')
    expect(records.has('f/b.jpg')).toBe(false)
    expect(storage.list.photos.map((p) => p.path)).toEqual(['f/b.jpg', 'g/a.jpg'])
    expect(storage.sinks.size).toBe(1)

    unsaved.length = 0
    expect(await photoImport.run(PROJECT)).toBe('done')
    expect(requests.filter((p) => p === 'f/b.jpg')).toHaveLength(1)
  })

  it('adds again what a closed tab left half imported', async () => {
    const list = { ...pendingList(record()), importing: ['f/a.jpg', 'f/b.jpg'] }
    const { photoImport, records, stored, library, added } = setup({ list })
    // One arrived whole, the record of the other has no original.
    records.set('f/a.jpg', { id: 'a', uuid: 'a', hasMeta: true })
    stored.set('a', content['f/a.jpg'].length)
    records.set('f/b.jpg', { id: 'b', uuid: 'b', hasMeta: false })

    expect(await photoImport.run(PROJECT)).toBe('done')

    expect(library.remove).toHaveBeenCalledWith('b')
    expect(added.flat()).toEqual(['b.jpg', 'g_a.jpg'])
  })

  it('stops while the GCP list is on its way, and asks for it again when it goes on', async () => {
    let asked
    const waiting = new Promise((resolve) => (asked = resolve))
    // A request that the session holds: only its signal ends it.
    let hold = ({ init }) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal.reason))
        asked()
      })
    const { photoImport, storage, importGcps } = setup({
      list: pendingList(record('f/gcp_list.txt')),
      hold: (call) => hold(call),
    })
    const run = photoImport.run(PROJECT)
    await waiting
    photoImport.pause()
    expect(await run).toBe('paused')
    expect(photoImport.state.phase).toBe('paused')
    expect(storage.list).toMatchObject({ gcpFile: 'f/gcp_list.txt', photos: [] })
    expect(importGcps).not.toHaveBeenCalled()

    hold = () => new Response('EPSG:4326')
    expect(await photoImport.run(PROJECT)).toBe('done')
    expect(importGcps).toHaveBeenCalledOnce()
  })

  it('has nothing to do for a project that waits for no photo', async () => {
    const { photoImport, requests } = setup({ list: null })

    expect(await photoImport.run(PROJECT)).toBe('none')
    expect(requests).toEqual([])
  })
})
