import { describe, it, expect } from 'vitest'
import { openRangeBlob } from './rangeBlob.js'
import { readZipIndex, zipEntryBlob, zipParts } from '../zip.js'
import { bytes, fakeApi, fileRoute, json } from './fakeRegistry.testutil.js'

const URL_OF_FILE = '/orgs/acme/ds/quarry/download/a.websfm'

async function open(data, { route, modified = {} } = {}) {
  const serve = fileRoute({ 'a.websfm': data }, { modified })
  const fake = fakeApi(route ? (call) => route(call, serve) : serve)
  return { ...fake, modified, blob: await openRangeBlob(fake.api, URL_OF_FILE) }
}

async function archive() {
  const parts = await zipParts([
    { name: 'data/a.json', data: new TextEncoder().encode('{"x":1}') },
    { name: 'images/b.jpg', data: bytes(5000) },
  ])
  return new Uint8Array(await new Blob(parts).arrayBuffer())
}

describe('range blob', () => {
  it('lets the ZIP reader take one entry without the rest', async () => {
    const data = await archive()
    const { blob, fetch } = await open(data)

    const index = await readZipIndex(blob)
    const entry = await zipEntryBlob(blob, index[0])

    expect(blob.size).toBe(data.length)
    expect(await entry.text()).toBe('{"x":1}')
    expect(new Uint8Array(await (await zipEntryBlob(blob, index[1])).arrayBuffer())).toEqual(bytes(5000))
    for (const call of fetch.calls) {
      expect(call.init.cache).toBe('no-store')
      expect(call.headers.get('Range')).toMatch(/^bytes=\d+-\d+$/)
    }
  })

  it.each([
    [[10, 20], 10, 20],
    [[-5], 95, 100],
    [[90, 500], 90, 100],
    [[60, 40], 60, 60],
  ])('slices %j as a Blob does', async (args, from, to) => {
    const { blob } = await open(bytes(100))
    const part = blob.slice(...args)
    expect(part.size).toBe(to - from)
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes(100).slice(from, to))
  })

  it.each([
    ['the file is written again', 'changed', (serve, state) => (call) => ((state.stamp = 'later'), serve(call))],
    ['the server sends it whole', 'rangeNotSupported', () => () => new Response(bytes(100))],
    ['it is gone', 'notFound', () => () => json(404, {})],
  ])('fails a read when %s', async (_name, kind, after) => {
    const modified = {}
    let broken = null
    const state = {
      set stamp(value) {
        modified['a.websfm'] = value
      },
    }
    const { blob } = await open(bytes(100), { modified, route: (call, serve) => (broken ?? serve)(call) })
    broken = after(fileRoute({ 'a.websfm': bytes(100) }, { modified }), state)

    await expect(blob.slice(0, 10).arrayBuffer()).rejects.toMatchObject({ kind })
  })

  it('fails when the file has another size', async () => {
    let size = 100
    const fake = fakeApi((call) => fileRoute({ 'a.websfm': bytes(size) })(call))
    const blob = await openRangeBlob(fake.api, URL_OF_FILE)
    size = 101

    await expect(blob.slice(0, 10).text()).rejects.toMatchObject({ kind: 'changed' })
  })

  it('refuses a server without ranges from the start', async () => {
    const fake = fakeApi(() => new Response(bytes(100)))
    await expect(openRangeBlob(fake.api, URL_OF_FILE)).rejects.toMatchObject({ kind: 'rangeNotSupported' })
  })
})
