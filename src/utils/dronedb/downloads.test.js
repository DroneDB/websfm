import { describe, it, expect, vi } from 'vitest'
import { createDownloadQueue } from './downloads.js'
import { downloadUrl } from '../../core/dronedb/urls.js'
import { bytes, fakeApi, fileRoute, json, memorySink, noAnswer, sha256 } from './fakeRegistry.testutil.js'

const url = (path) => downloadUrl('acme', 'quarry', path)

function photos(count, size = 100) {
  const data = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f/${i}.jpg`, bytes(size, i + 1)]))
  const files = Object.keys(data).map((path) => ({ id: path, url: url(path), size, sink: memorySink() }))
  return { data, files }
}

const run = (route, files) => {
  const fake = fakeApi(route)
  const queue = createDownloadQueue({ api: fake.api, files })
  return { ...fake, queue }
}

describe('download queue', () => {
  it('fetches every file, never more than four at once, and tells the progress', async () => {
    const { data, files } = photos(11)
    const serve = fileRoute(data)
    let open = 0
    let most = 0
    const { queue } = run(async (call) => {
      most = Math.max(most, ++open)
      await new Promise((resolve) => setTimeout(resolve, 1))
      open--
      return serve(call)
    }, files)
    let last
    queue.on('progress', (p) => (last = p))

    const summary = await queue.start()

    expect(most).toBe(4)
    expect(summary.done).toHaveLength(11)
    expect(files[7].sink.data).toEqual(data['f/7.jpg'])
    expect(last).toEqual({ loadedBytes: 1100, totalBytes: 1100, doneFiles: 11, failedFiles: 0, totalFiles: 11 })
  })

  it.each([
    ['seconds', '7', 7000],
    ['an HTTP date', new Date(5000).toUTCString(), 5000],
    ['no value', null, 10_000],
  ])('waits out a 429 with %s without failing the file', async (_name, value, wait) => {
    const { data, files } = photos(1)
    const serve = fileRoute(data)
    let refusals = 3
    const { queue, clock } = run((call) => {
      if (!refusals--) return serve(call)
      clock.time = 0
      return json(429, {}, value ? { 'Retry-After': value } : {})
    }, files)

    const summary = await queue.start()

    expect(summary.failed).toEqual([])
    expect(clock.waits).toEqual([wait, wait, wait])
  })

  it('keeps what arrived when the network stops, and retry() fetches only the rest', async () => {
    const { data, files } = photos(8)
    const serve = fileRoute(data, { cut: { 'f/5.jpg': 40 } })
    let answers = 0
    let down = true
    const { queue, fetch } = run((call) => (down && answers++ >= 6 ? noAnswer() : serve(call)), files)

    const stopped = await queue.start()

    expect(stopped.done).toHaveLength(5)
    expect(stopped.failed.map((f) => f.error.kind)).toEqual(['network', 'network', 'network'])
    expect(files[5].sink.data).toHaveLength(40)

    down = false
    fetch.calls.length = 0
    const summary = await queue.retry()

    expect(summary.done).toHaveLength(8)
    expect(fetch.calls.map((c) => c.url)).toEqual([url('f/5.jpg'), url('f/6.jpg'), url('f/7.jpg')])
    expect(fetch.calls[0].headers.get('Range')).toBe('bytes=40-')
    expect(fetch.calls[0].headers.get('If-Range')).toBe('Mon, 21 Dec 2026 10:00:00 GMT')
    expect(files[5].sink.data).toEqual(data['f/5.jpg'])
  })

  const whole = bytes(100)
  const held = [
    ['a whole file is not asked for again', whole, {}, [], 'done'],
    ['a whole file of two versions is fetched again', [...whole.slice(0, 30), ...bytes(70, 9)], {}, [null], 'done'],
    ['a part goes on where it stopped', whole.slice(0, 30), {}, ['bytes=30-'], 'done'],
    ['a part longer than the file starts over', bytes(120), {}, [null], 'done'],
    ['a part of another version fails the hash', bytes(30, 9), {}, ['bytes=30-'], 'hashMismatch'],
    ['a part of a file of another size is dropped', whole.slice(0, 30), { size: 90 }, ['bytes=30-'], 'sizeMismatch'],
    ['a short file is refused', [], { size: 120 }, [null], 'sizeMismatch'],
    ['a long file is refused', [], { size: 80 }, [null], 'sizeMismatch'],
  ]
  it.each(held)('%s', async (_name, initial, change, ranges, outcome) => {
    const sink = memorySink(initial)
    const deliver = vi.fn(async () => {})
    const file = { id: 'a', url: url('a.jpg'), size: 100, hash: await sha256(whole), sink, deliver, ...change }
    const { queue, fetch } = run(fileRoute({ 'a.jpg': whole }), [file])

    const summary = await queue.start()

    expect(fetch.calls.map((c) => c.headers.get('Range'))).toEqual(ranges)
    expect(summary.failed[0]?.error.kind ?? 'done').toBe(outcome)
    expect(sink.data).toEqual(outcome === 'done' ? whole : new Uint8Array())
    expect(deliver).toHaveBeenCalledTimes(outcome === 'done' ? 1 : 0)
  })

  it.each([
    ['one answer is not read again', { 'a.jpg': 100 }, 1, 0],
    ['two answers is checked', { 'a.jpg': 40 }, 2, 1],
  ])('a file complete from %s when its connection was lost at the end', async (_name, cut, answers, reads) => {
    const sink = memorySink()
    const read = vi.spyOn(sink, 'read')
    const file = { id: 'a', url: url('a.jpg'), size: 100, hash: await sha256(whole), sink }
    const serve = fileRoute({ 'a.jpg': whole }, { cut })
    const { queue, fetch } = run(
      (call) => {
        // The second answer also ends in an error, after its last byte.
        if (call.headers.get('Range')) cut['a.jpg'] = 60
        return serve(call)
      },
      [file],
    )

    for (let i = 0; i < answers; i++) expect((await queue.start()).failed[0].error.kind).toBe('network')
    expect((await queue.retry()).done).toEqual(['a'])

    expect(fetch.calls).toHaveLength(answers)
    expect(read).toHaveBeenCalledTimes(reads)
  })

  it.each([
    [404, 'notFound'],
    [401, 'unauthorized'],
    [500, 'http'],
  ])('names a %i and goes on with the other files', async (status, kind) => {
    const { data, files } = photos(3)
    const serve = fileRoute(data)
    const { queue } = run((call) => (call.url === url('f/1.jpg') ? json(status, { detail: 'no' }) : serve(call)), files)

    const summary = await queue.start()

    expect(summary.done).toEqual(['f/0.jpg', 'f/2.jpg'])
    expect(summary.failed[0].error).toMatchObject({ kind, status, message: 'no' })
  })

  it('cancels without failing anything and starts again later', async () => {
    const { data, files } = photos(9)
    const serve = fileRoute(data)
    const { queue } = run(serve, files)
    queue.on('file', ({ id, status }) => status === 'done' && id === 'f/0.jpg' && queue.cancel())

    const stopped = await queue.start()

    expect(stopped.cancelled).toBe(true)
    expect(stopped.failed).toEqual([])
    expect(stopped.pending.length).toBeGreaterThan(0)
    expect((await queue.start()).done).toHaveLength(9)
  })
})
