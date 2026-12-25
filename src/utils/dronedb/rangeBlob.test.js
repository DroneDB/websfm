import { describe, it, expect, vi } from 'vitest'
import { openRangeBlob } from './rangeBlob.js'
import { crc32, readZipIndex, zipEntryBlob, zipParts } from '../zip.js'
import { bytes, fakeApi, fileRoute, json, noAnswer } from './fakeRegistry.testutil.js'

const URL_OF_FILE = '/orgs/acme/ds/quarry/download/a.websfm'

async function open(data, { route, modified = {}, cut = {}, ...options } = {}) {
  const serve = fileRoute({ 'a.websfm': data }, { modified, cut })
  const fake = fakeApi(route ? (call) => route(call, serve) : serve)
  const { sleep, now } = fake
  return { ...fake, modified, cut, blob: await openRangeBlob(fake.api, URL_OF_FILE, { sleep, now, ...options }) }
}

const rangesOf = (fetch) => fetch.calls.map((c) => c.headers.get('Range'))
const askedBytes = (fetch) =>
  rangesOf(fetch).map((range) => {
    const [first, last] = /^bytes=(\d+)-(\d+)$/.exec(range).slice(1).map(Number)
    return last - first + 1
  })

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

  it('reads thousands of small entries in order with a few long requests', async () => {
    const entries = Array.from({ length: 5000 }, (_, i) => ({
      name: `keypoints/${i}.bin`,
      data: bytes(1000 + (i % 7) * 300, i),
    }))
    const data = new Uint8Array(await new Blob(await zipParts(entries)).arrayBuffer())
    const blockBytes = 2 ** 20
    const { blob, fetch } = await open(data, { blockBytes })

    // What is read before a download must stay small.
    const index = await readZipIndex(blob)
    await (await zipEntryBlob(blob, index[0])).arrayBuffer()
    expect(askedBytes(fetch).reduce((a, b) => a + b)).toBeLessThan(data.length / 10)

    for (const entry of index) {
      const content = new Uint8Array(await (await zipEntryBlob(blob, entry)).arrayBuffer())
      expect(crc32(content)).toBe(entry.crc)
    }
    expect(Math.max(...askedBytes(fetch))).toBeLessThanOrEqual(blockBytes)
    expect(fetch.calls.length).toBeLessThanOrEqual(Math.ceil(data.length / blockBytes) + 10)
  })

  it('gives an entry larger than a block piece by piece', async () => {
    const data = bytes(10_000)
    const { blob, fetch } = await open(data, { blockBytes: 1000 })
    const reader = blob.slice(500).stream().getReader()
    const { value } = await reader.read()
    expect(value).toEqual(data.slice(500, 500 + value.length))
    // The size, and no more than the pieces taken and the next one.
    expect(fetch.calls.length).toBeLessThanOrEqual(3)

    let at = 500 + value.length
    for (let next; !(next = await reader.read()).done; at += next.value.length)
      expect(next.value).toEqual(data.slice(at, at + next.value.length))
    expect(at).toBe(data.length)
    expect(Math.max(...askedBytes(fetch))).toBe(1000)
  })

  it('goes on from the last byte when an answer stops, and waits out a refusal', async () => {
    let refusals = 1
    const { blob, fetch, cut, clock } = await open(bytes(100), {
      route: (call, serve) =>
        call.headers.get('Range') === 'bytes=40-99' && refusals-- > 0
          ? json(429, {}, { 'Retry-After': '7' })
          : serve(call),
    })
    cut['a.websfm'] = 40

    expect(new Uint8Array(await blob.slice(0, 100).arrayBuffer())).toEqual(bytes(100))
    expect(rangesOf(fetch)).toEqual(['bytes=0-0', 'bytes=0-99', 'bytes=40-99', 'bytes=40-99'])
    expect(clock.waits).toEqual([7000])
  })

  // An answer that stops after 40 of 100 bytes; `rest` answers the request for the others.
  async function stopped(rest, options) {
    const state = { cut: {}, modified: {} }
    const opened = await open(bytes(100), {
      ...state,
      ...options,
      route: (call, serve) => (call.headers.get('Range') === 'bytes=40-99' ? rest(call, serve, state) : serve(call)),
    })
    state.cut['a.websfm'] = 40
    return opened
  }

  it.each([
    ['the connection', () => noAnswer()],
    ['the server', () => json(503, {})],
  ])('waits while %s is away in the middle of an entry, then goes on from the last byte', async (_name, away) => {
    let failures = 3
    const onWaiting = vi.fn()
    const { blob, fetch, clock } = await stopped((call, serve) => (failures-- > 0 ? away() : serve(call)), {
      onWaiting,
    })

    expect(new Uint8Array(await blob.slice(0, 100).arrayBuffer())).toEqual(bytes(100))
    expect(clock.waits).toEqual([2000, 4000, 8000])
    expect(rangesOf(fetch).slice(1)).toEqual(['bytes=0-99', ...Array(4).fill('bytes=40-99')])
    expect(onWaiting.mock.calls.flat()).toEqual([false, true, true, true, false])
  })

  const window = 600_000
  it.each([
    ['the connection stays away', 'network', window, () => noAnswer()],
    ['the rest brings no byte', 'network', window, (call, serve, state) => ((state.cut['a.websfm'] = 0), serve(call))],
    ['the server stays away', 'unavailable', window, () => json(502, null)],
    ['access is refused', 'forbidden', 0, () => json(403, {})],
    [
      'the rest is of another version',
      'changed',
      0,
      (call, serve, state) => ((state.modified['a.websfm'] = 'later'), serve(call)),
    ],
  ])('fails after an answer that stops when %s', async (_name, kind, waited, rest) => {
    const { blob, clock } = await stopped(rest)

    await expect(blob.slice(0, 100).arrayBuffer()).rejects.toMatchObject({ kind })
    expect(clock.time).toBeGreaterThanOrEqual(waited)
    expect(clock.time).toBeLessThan(waited + 61_000)
  })

  it('refuses a server without ranges from the start', async () => {
    const fake = fakeApi(() => new Response(bytes(100)))
    await expect(openRangeBlob(fake.api, URL_OF_FILE)).rejects.toMatchObject({ kind: 'rangeNotSupported' })
  })
})
