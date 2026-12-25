// The small part of a Registry and of a browser that the client's tests talk to.

import { createApi } from './http.js'
import { abortError } from './errors.js'

export const json = (status, body, headers = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

export const noAnswer = () => {
  throw new TypeError('Failed to fetch')
}

export function fakeFetch(route) {
  const calls = []
  const fetch = async (url, init = {}) => {
    if (init.signal?.aborted) throw abortError()
    const call = { url, method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body, init }
    calls.push(call)
    return route(call)
  }
  fetch.calls = calls
  return fetch
}

/** An api whose waits take no time and move its clock. */
export function fakeApi(route) {
  const clock = { time: 0, waits: [] }
  const sleep = async (ms, signal) => {
    if (signal?.aborted) throw abortError()
    clock.waits.push(ms)
    clock.time += ms
  }
  const now = () => clock.time
  const fetch = fakeFetch(route)
  return { api: createApi({ fetch, sleep, now }), fetch, clock, sleep, now }
}

export const bytes = (length, seed = 1) => Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251)

export async function sha256(data) {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function memorySink(initial = []) {
  const sink = {
    data: Uint8Array.from(initial),
    size: async () => sink.data.length,
    read: async () => new Blob([sink.data]),
    async open(offset) {
      let data = sink.data.slice(0, offset)
      return {
        write: async (chunk) => {
          data = Uint8Array.from([...data, ...chunk])
        },
        close: async () => {
          sink.data = data
        },
        abort: async () => {},
      }
    },
  }
  return sink
}

/**
 * The download endpoint over `files` (path → bytes), with ranges. `cut[path]` ends the
 * next answer for that file after so many bytes, as a lost connection does.
 */
export function fileRoute(files, { modified = {}, cut = {} } = {}) {
  return ({ url, headers }) => {
    const path = decodeURIComponent(url.split('/download/')[1])
    const data = files[path]
    if (!data) return json(404, { detail: `Cannot find '${path}'` })
    const stamp = modified[path] ?? 'Mon, 21 Dec 2026 10:00:00 GMT'
    const condition = headers.get('If-Range')
    const range = /^bytes=(\d+)-(\d*)$/.exec(headers.get('Range') ?? '')
    let from = 0
    let to = data.length
    let status = 200
    const answer = { 'Last-Modified': stamp }
    if (range && (!condition || condition === stamp)) {
      from = Number(range[1])
      if (from >= data.length) return json(416, {}, { 'Content-Range': `bytes */${data.length}` })
      to = range[2] ? Math.min(data.length, Number(range[2]) + 1) : data.length
      status = 206
      answer['Content-Range'] = `bytes ${from}-${to - 1}/${data.length}`
    }
    const part = data.slice(from, to)
    const limit = cut[path]
    delete cut[path]
    let sent = false
    const body = new ReadableStream({
      pull(controller) {
        if (!sent) controller.enqueue(part.slice(0, limit))
        else if (limit !== undefined) controller.error(new TypeError('network error'))
        else controller.close()
        sent = true
      },
    })
    return new Response(body, { status, headers: answer })
  }
}

/**
 * The upload endpoints of one dataset. `intercept(call, handle)` may answer in place of
 * the server, or call `handle()` first and then lose the answer.
 */
export function uploadRoute(intercept = () => undefined) {
  const server = { sessions: new Map(), files: new Map(), receipts: new Map(), log: [] }
  const missing = (s) => Array.from({ length: s.total }, (_, i) => i).filter((i) => !s.chunks.has(i))
  const created = (path, size) => json(201, { path, size })

  async function handle({ url, method, body }) {
    const [, rest] = url.split('/obj')
    if (rest === '') {
      const path = body.get('path')
      server.files.set(path, new Uint8Array(await body.get('file').arrayBuffer()))
      return created(path, server.files.get(path).length)
    }
    const [, , fileId, action] = rest.split('/')
    if (!fileId) {
      const id = body.get('fileId')
      const session = server.sessions.get(id) ?? { total: Number(body.get('totalChunks')), chunks: new Map() }
      session.path = body.get('path')
      session.chunks.set(Number(body.get('chunkIndex')), new Uint8Array(await body.get('chunk').arrayBuffer()))
      server.sessions.set(id, session)
      return json(200, { missing: missing(session) })
    }
    if (action === 'commit' && server.receipts.has(fileId)) return created(...server.receipts.get(fileId))
    const session = server.sessions.get(fileId)
    if (!session) return json(404, { detail: 'Unknown upload' })
    if (method === 'DELETE') {
      server.sessions.delete(fileId)
      return json(204, null)
    }
    if (method === 'GET') return json(200, { missing: missing(session) })
    if (missing(session).length) return json(409, { detail: 'Upload is missing chunks', noRetry: false })
    const parts = Array.from({ length: session.total }, (_, i) => session.chunks.get(i))
    server.files.set(session.path, new Uint8Array(await new Blob(parts).arrayBuffer()))
    server.receipts.set(fileId, [session.path, server.files.get(session.path).length])
    server.sessions.delete(fileId)
    return created(...server.receipts.get(fileId))
  }

  server.route = async (call) => {
    const [, rest] = call.url.split('/obj')
    const what = call.method === 'DELETE' ? 'delete' : rest === '' ? 'single' : rest === '/chunk' ? 'chunk' : null
    const name = what ?? (rest.endsWith('/commit') ? 'commit' : 'status')
    server.log.push(name === 'chunk' ? `chunk ${call.body.get('chunkIndex')}` : name)
    return (await intercept({ ...call, name }, () => handle(call))) ?? handle(call)
  }
  return server
}
