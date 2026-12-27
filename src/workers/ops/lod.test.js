import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { makeLodOps } from './lod.js'
import { CHUNK_MAX } from '../../core/lod/build.js'

// OPFS in memory, with the rule that matters here: what is open cannot be removed.
let made = () => {} // told the name of each new file
const failed = (name) => Object.assign(new Error(name), { name })
function fakeDir() {
  const entries = new Map()
  const inUse = (e) => e.open > 0 || [...(e.entries?.values() ?? [])].some(inUse)
  const get = (name, create, make) => {
    if (!entries.has(name)) {
      if (!create) throw failed('NotFoundError')
      entries.set(name, make())
      made(name)
    }
    return entries.get(name)
  }
  return {
    entries,
    getDirectoryHandle: async (name, { create } = {}) => get(name, create, fakeDir),
    getFileHandle: async (name, { create } = {}) => get(name, create, fakeFile),
    async removeEntry(name) {
      if (!entries.has(name)) throw failed('NotFoundError')
      if (inUse(entries.get(name))) throw failed('NoModificationAllowedError')
      entries.delete(name)
    },
  }
}
function fakeFile() {
  const file = { open: 0, bytes: new Uint8Array(0) }
  const put = (u8, at) => {
    const grown = new Uint8Array(Math.max(file.bytes.length, at + u8.length))
    grown.set(file.bytes)
    grown.set(u8, at)
    file.bytes = grown
  }
  const opened = (handle) => {
    file.open++
    const close = async () => void file.open--
    return { ...handle, close, abort: close }
  }
  Object.assign(file, {
    createSyncAccessHandle: async () =>
      opened({
        write: (u8, { at }) => put(u8, at),
        read: (out, { at }) => out.set(file.bytes.subarray(at, at + out.length)),
        getSize: () => file.bytes.length,
      }),
    createWritable: async () => opened({ write: async (u8) => put(u8, file.bytes.length) }),
    getFile: async () => new Blob([file.bytes]),
  })
  return file
}

let root, dir
beforeEach(() => {
  root = fakeDir()
  dir = fakeDir()
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => root } })
})
afterEach(() => vi.unstubAllGlobals())
const tmp = async () => (await root.getDirectoryHandle('websfm')).getDirectoryHandle('tmp')

// Enough points for two chunks, so that a pool would share them.
const count = CHUNK_MAX + 1000
const cloud = () => {
  const pos = new Float32Array(3 * count)
  for (let i = 0; i < count; i++) pos.set([(i % 1500) * 0.7, Math.floor(i / 1500) * 0.9, i % 7], 3 * i)
  return { count, pos, col: null, attributes: {} }
}

describe('an octree build that is given up', () => {
  const ops = makeLodOps()
  // Runs `job`, given up as soon as it makes a file whose name `at` knows.
  const giveUpAt = async (at, job) => {
    const stop = new AbortController()
    made = (name) => at.test(name) && stop.abort()
    const how = await job({ emit: () => {}, signal: stop.signal }).then(
      () => 'finished',
      () => 'stopped',
    )
    made = () => {}
    return how
  }

  it('stops while it sorts the points, in the join and in a chunk, with no file open, and what it wrote can go', async () => {
    const folders = () => root.entries.get('websfm')?.entries.get('tmp')?.entries
    const build = (context) => ops.buildLod([{ cloud: cloud(), dir, name: 'a', pool: { tmpDir: 'build-a' } }], context)
    expect(await giveUpAt(/^c/, build)).toBe('stopped')
    expect([...folders().keys()]).toEqual([])

    const { pooled: state } = (await build({ emit: () => {} })).result
    expect(state.chunks.length).toBeGreaterThan(1)
    const parts = []
    for (const [index, chunk] of state.chunks.entries())
      if (index)
        parts.push({ index, ...(await ops.buildLodChunk([{ tmpDir: 'build-a', state, chunk, index }])).result })
    const chunk = (context) =>
      ops.buildLodChunk([{ tmpDir: 'build-a', state, chunk: state.chunks[0], index: 0 }], context)
    expect(await giveUpAt(/^part-0/, chunk)).toBe('stopped')
    await (await tmp()).removeEntry('build-a')

    await (await tmp()).getDirectoryHandle('build-a', { create: true })
    const join = (context) => ops.finishLodPool([{ tmpDir: 'build-a', state, parts, dir, name: 'a' }], context)
    expect(await giveUpAt(/^a\.lod/, join)).toBe('stopped')
    expect([...folders().keys(), ...dir.entries.keys()]).toEqual([])
  })
})
