import { describe, it, expect } from 'vitest'
import { createUploader } from './uploads.js'
import { bytes, fakeApi, json, noAnswer, sha256, uploadRoute } from './fakeRegistry.testutil.js'

function setup(intercept) {
  const server = uploadRoute(intercept)
  const fake = fakeApi(server.route)
  let ids = 0
  const uploader = createUploader({
    api: fake.api,
    sleep: fake.sleep,
    now: fake.now,
    newId: () => `upload-${++ids}`,
    chunkBytes: 10,
    singleLimit: 25,
  })
  return { ...fake, server, uploader }
}

const target = { org: 'acme', ds: 'quarry', path: 'out/model.tif' }
const data = bytes(35)
const blob = () => new Blob([data])

const streamOf = (parts) =>
  new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })

// Answers the named request in place of the server, so many times.
const answering = (name, answer, times = Infinity) => {
  let left = times
  return (call) => (call.name === name && left-- > 0 ? answer(call) : undefined)
}

describe('upload', () => {
  it.each([
    ['a small file in one request', 25, {}, ['single']],
    ['a large one in chunks', 26, {}, ['chunk 0', 'chunk 1', 'chunk 2', 'commit']],
    ['a project file in chunks', 5, { path: 'survey.websfm' }, ['chunk 0', 'commit']],
    ['a replacement of a known version in chunks', 5, { expectedHash: 'abc' }, ['chunk 0', 'commit']],
  ])('sends %s', async (_name, size, change, log) => {
    const { server, uploader } = setup()

    const result = await uploader.upload({ ...target, ...change, source: new Blob([bytes(size)]) }).run()

    expect(result).toMatchObject({ ok: true, entry: { size } })
    expect(server.log).toEqual(log)
    expect(server.files.get(change.path ?? target.path)).toEqual(bytes(size))
  })

  it('names the version it replaces and reports the progress', async () => {
    const { fetch, uploader } = setup()
    const sent = []

    await uploader
      .upload({ ...target, source: blob(), overwrite: true, expectedHash: 'abc', onProgress: (p) => sent.push(p.sent) })
      .run()

    expect(Object.fromEntries(fetch.calls.at(-1).body)).toEqual({ overwrite: 'true', expectedHash: 'abc' })
    expect(fetch.calls[0].body.get('overwrite')).toBe('true')
    expect(sent).toEqual([10, 20, 30, 35])
  })

  const outcomes = [
    ['exists', 409, { conflictPath: 'out/model.tif', noRetry: true }, { conflictPath: 'out/model.tif' }],
    ['changed', 409, { hashMismatch: true, currentHash: 'def', noRetry: true }, { currentHash: 'def' }],
    ['tooLarge', 413, {}, {}],
    ['quota', 507, { detail: 'Not enough space', noRetry: true }, { message: 'Not enough space' }],
    ['refused', 400, { detail: 'Blocked extension' }, { message: 'Blocked extension' }],
    ['forbidden', 403, {}, {}],
  ]
  it.each(outcomes)('ends as %s at a %i of the commit and removes its chunks', async (reason, status, body, more) => {
    const { server, uploader } = setup(answering('commit', () => json(status, body)))

    const result = await uploader.upload({ ...target, source: blob() }).run()

    expect(result).toMatchObject({ ok: false, reason, status, retryable: false, outcomeUnknown: false, ...more })
    expect(server.log.filter((l) => l === 'commit')).toHaveLength(1)
    expect(server.sessions.size).toBe(0)
  })

  it.each([
    ['chunk', 'a 503', () => json(503, { noRetry: false }, { 'Retry-After': '4' }), [4000, 4000]],
    ['chunk', 'no answer', noAnswer, [2000, 4000]],
    ['commit', 'a running commit', () => json(409, { noRetry: false, detail: 'in progress' }), [2000, 4000]],
    ['commit', 'a busy dataset', () => json(409, { datasetBusy: 'import' }), [10_000, 10_000]],
    ['commit', 'a 429', () => json(429, {}, { 'Retry-After': '3' }), [3000, 3000]],
    ['single', 'a 502', () => json(502, null), [2000, 4000]],
  ])('sends a %s again after %s', async (name, _what, answer, waits) => {
    const { server, uploader, clock } = setup(answering(name, answer, 2))

    const size = name === 'single' ? 20 : 35
    const result = await uploader.upload({ ...target, source: new Blob([bytes(size)]) }).run()

    expect(result.ok).toBe(true)
    expect(clock.waits).toEqual(waits)
    expect(server.files.get(target.path)).toEqual(bytes(size))
  })

  it.each([
    ['busy', () => json(409, { datasetBusy: 'import', detail: 'A task runs' }), 600_000],
    ['unavailable', () => json(503, {}), 600_000],
  ])('gives up as %s after ten minutes and keeps the chunks for another try', async (reason, answer, limit) => {
    let blocked = true
    const { server, uploader, clock } = setup((call) => (blocked && call.name === 'commit' ? answer() : undefined))
    const upload = uploader.upload({ ...target, source: blob() })

    const result = await upload.run()

    expect(result).toMatchObject({ ok: false, reason, retryable: true })
    expect(clock.time).toBeGreaterThanOrEqual(limit)
    expect(clock.time).toBeLessThan(limit + 61_000)
    expect(server.sessions.size).toBe(1)

    blocked = false
    server.log.length = 0
    expect((await upload.run()).ok).toBe(true)
    expect(server.log).toEqual(['commit'])
  })

  it('resumes with the chunks the server lacks', async () => {
    let down = true
    const { server, uploader } = setup((call) =>
      down && call.name === 'chunk' && call.body.get('chunkIndex') === '2' ? noAnswer() : undefined,
    )
    const upload = uploader.upload({ ...target, source: blob() })

    expect(await upload.run()).toMatchObject({ reason: 'network', retryable: true, outcomeUnknown: false })

    down = false
    server.log.length = 0
    expect((await upload.run()).ok).toBe(true)
    expect(server.log).toEqual(['status', 'chunk 2', 'chunk 3', 'commit'])
    expect(server.files.get(target.path)).toEqual(data)
  })

  it('sends again a chunk the commit misses', async () => {
    let lose = true
    const { server, uploader } = setup((call) => {
      if (call.name !== 'commit' || !lose) return undefined
      lose = false
      server.sessions.get('upload-1').chunks.delete(1)
    })

    expect((await uploader.upload({ ...target, source: blob() }).run()).ok).toBe(true)
    expect(server.log.slice(4)).toEqual(['commit', 'status', 'status', 'chunk 1', 'commit'])
  })

  it('asks again for a commit whose answer was lost, without sending the chunks', async () => {
    let down = true
    const { server, uploader } = setup(async (call, handle) => {
      if (call.name !== 'commit' || !down) return undefined
      await handle()
      return noAnswer()
    })
    const upload = uploader.upload({ ...target, source: blob(), expectedHash: 'abc' })

    expect(await upload.run()).toMatchObject({ reason: 'network', retryable: true, outcomeUnknown: true })

    down = false
    server.log.length = 0
    expect((await upload.run()).ok).toBe(true)
    expect(server.log).toEqual(['commit'])
  })

  it('waits for a commit the server still works on, without sending the chunks again', async () => {
    let pending = 2
    const { server, uploader, clock } = setup(async (call, handle) => {
      if (call.name !== 'commit' || !pending) return undefined
      if (pending-- === 2) await handle()
      return json(503, { noRetry: false }, { 'Retry-After': '5' })
    })

    const result = await uploader.upload({ ...target, source: blob(), overwrite: true, expectedHash: 'abc' }).run()

    expect(result).toEqual({ ok: true, entry: { path: target.path, size: 35 } })
    expect(clock.waits).toEqual([5000, 5000])
    expect(server.log).toEqual(['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3', 'commit', 'commit', 'commit'])
  })

  it.each([
    ['is its own file', data, true, { ok: true }],
    ['cannot be told from its own', null, true, { ok: false, reason: 'changed', outcomeUnknown: true }],
    ['is the file of another writer', bytes(35, 9), false, { ok: false, reason: 'changed', outcomeUnknown: false }],
  ])('tells a conflict from a commit it lost: the version there %s', async (_name, there, lost, ending) => {
    const currentHash = there && (await sha256(there))
    let commits = 0
    const { server, uploader } = setup((call) => {
      if (call.name !== 'commit') return undefined
      // The server took the file, then forgot the upload: it asks for the chunks again.
      if (lost && ++commits === 1) return noAnswer()
      if (lost && commits === 2) return server.sessions.clear()
      return json(409, { hashMismatch: true, currentHash })
    })

    const result = await uploader.upload({ ...target, source: blob(), overwrite: true, expectedHash: 'abc' }).run()

    expect(result).toMatchObject(ending)
    if (result.ok) expect(result.entry).toEqual({ path: target.path, hash: currentHash, size: 35 })
    expect(server.sessions.size).toBe(0)
  })

  it('removes its chunks when it is canceled, and when it is given up', async () => {
    const cancel = new AbortController()
    const canceled = setup((call) => (call.name === 'chunk' ? cancel.abort() : undefined))

    const result = await canceled.uploader.upload({ ...target, source: blob() }).run({ signal: cancel.signal })

    expect(result).toMatchObject({ reason: 'cancelled', outcomeUnknown: false })
    expect(canceled.server.log).toEqual(['chunk 0', 'delete'])
    expect(canceled.server.sessions.size).toBe(0)

    const givenUp = setup(answering('commit', () => json(503, {})))
    const upload = givenUp.uploader.upload({ ...target, source: blob() })
    await upload.run()
    await upload.discard()
    expect(givenUp.server.sessions.size).toBe(0)
  })
})

describe('a source that changes during the upload', () => {
  // A File whose file was written again: every read fails, and fetch says it as a lost network.
  const stale = () => Object.assign(new Error('The requested file could not be read'), { name: 'NotReadableError' })
  class Snapshot extends Blob {
    state = { readable: true }
    slice(...range) {
      return Object.assign(new Snapshot([super.slice(...range)]), { state: this.state })
    }
    arrayBuffer() {
      return this.state.readable ? super.arrayBuffer() : Promise.reject(stale())
    }
  }
  const rewritten = new Error('images.json was rewritten')
  const changedAfter = (calls) => {
    let left = calls
    return async () => {
      if (left-- <= 0) throw rewritten
    }
  }

  it.each([
    ['chunk', 35, { verify: async () => {} }, { reason: 'sourceUnreadable', cause: { name: 'NotReadableError' } }],
    ['chunk', 35, { verify: changedAfter(0) }, { reason: 'sourceChanged', cause: rewritten }],
    ['single', 20, {}, { reason: 'sourceUnreadable', cause: { name: 'NotReadableError' } }],
    ['single', 20, { verify: changedAfter(1) }, { reason: 'sourceChanged', cause: rewritten }],
  ])('names a %s of %i bytes it cannot read, without waiting for a network', async (name, size, options, ending) => {
    const source = new Snapshot([bytes(size)])
    const { server, uploader, clock } = setup((call) => {
      if (call.name !== name) return undefined
      source.state.readable = false
      return noAnswer()
    })

    const result = await uploader.upload({ ...target, source, ...options }).run()

    expect(result).toMatchObject({ ok: false, retryable: false, ...ending })
    expect(clock.waits).toEqual([])
    expect(server.sessions.size).toBe(0)
  })

  const write = {
    upload: (uploader, options) => uploader.upload({ ...target, ...options, source: blob() }).run(),
    async sink(uploader, options) {
      const sink = uploader.sink({ ...target, ...options, size: 35 })
      try {
        await sink.write(data)
        return { ok: true, entry: await sink.close() }
      } catch (error) {
        return { ok: false, reason: error.kind, ...error, cause: error.cause }
      }
    },
  }
  it.each([
    ['upload', 'before the commit', undefined, ['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3', 'delete']],
    ['sink', 'before the commit', undefined, ['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3', 'delete']],
    ['upload', 'after a lost chunk', answering('chunk', noAnswer), ['chunk 0', 'delete']],
    ['sink', 'after a lost chunk', answering('chunk', noAnswer), ['chunk 0', 'delete']],
  ])('ends an %s whose verify fails %s', async (kind, _when, intercept, log) => {
    const { server, uploader, clock } = setup(intercept)

    const result = await write[kind](uploader, { verify: changedAfter(0) })

    expect(result).toMatchObject({ ok: false, reason: 'sourceChanged', retryable: false, cause: rewritten })
    expect(result.outcomeUnknown).toBe(false)
    expect(server.log).toEqual(log)
    expect(clock.waits).toEqual([])
    expect(server.files.size).toBe(0)
  })

  it('no longer matters once the commit is asked', async () => {
    const { uploader } = setup(answering('commit', noAnswer, 1))

    expect(await write.upload(uploader, { verify: changedAfter(1) })).toMatchObject({ ok: true })
  })
})

describe('streamed upload', () => {
  const parts = [data.slice(0, 7), data.slice(7, 31), data.slice(31)]

  it('cuts a stream into chunks', async () => {
    const { server, uploader } = setup()

    const result = await uploader.upload({ ...target, source: streamOf(parts), size: 35 }).run()

    expect(result.ok).toBe(true)
    expect(server.log).toEqual(['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3', 'commit'])
    expect(server.files.get(target.path)).toEqual(data)
  })

  it('takes the writes of an export, from buffers the writer reuses', async () => {
    const { server, uploader } = setup()
    const sink = uploader.sink({ ...target, path: 'a.websfm', size: 35 })
    const reused = new Uint8Array(5)

    for (let at = 0; at < 35; at += 5) {
      reused.set(data.subarray(at, at + 5))
      await sink.write(reused)
    }
    const entry = await sink.close()
    await sink.abort()

    expect(entry).toEqual({ path: 'a.websfm', size: 35 })
    expect(sink.entry).toBe(entry)
    expect(server.files.get('a.websfm')).toEqual(data)
    expect(server.log).not.toContain('delete')
  })

  it.each([
    ['fewer bytes than announced', 40, undefined, 'sizeMismatch'],
    ['more bytes than announced', 30, undefined, 'sizeMismatch'],
    ['a refused commit', 35, answering('commit', () => json(409, { hashMismatch: true })), 'changed'],
    ['a server that stays away', 35, (call) => (call.name === 'chunk' ? noAnswer() : undefined), 'network'],
  ])('ends and removes its chunks after %s', async (_name, size, intercept, reason) => {
    const { server, uploader } = setup(intercept)

    const result = await uploader.upload({ ...target, source: streamOf(parts), size }).run()

    expect(result).toMatchObject({ ok: false, reason, retryable: false })
    expect(server.sessions.size).toBe(0)
    expect(server.files.size).toBe(0)
  })

  it('removes its chunks when it is canceled', async () => {
    const cancel = new AbortController()
    const { server, uploader } = setup((call) => (call.name === 'chunk' ? cancel.abort() : undefined))

    const result = await uploader
      .upload({ ...target, source: streamOf(parts), size: 35 })
      .run({ signal: cancel.signal })

    expect(result.reason).toBe('cancelled')
    expect(server.log).toEqual(['chunk 0', 'delete'])
  })
})
