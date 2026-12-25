import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createSession } from './session.js'
import { fakeFetch, json, noAnswer } from './fakeRegistry.testutil.js'

const ORIGIN = 'https://hub.example'
const HOUR = 3600
const base64Url = (value) => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const inSeconds = () => Math.floor(Date.now() / 1000)
let serial = 0
const tokenFor = (userId, lasts = 7 * 24 * HOUR) =>
  `${base64Url({ alg: 'HS256' })}.${base64Url({ unique_name: userId, exp: inSeconds() + lasts, n: ++serial })}.sig`

// The localStorage the Hub's tabs share, and what another tab does to it.
function sharedStorage() {
  const values = new Map()
  let listener = () => {}
  const storage = {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => values.set(key, String(value)),
    watch: (fn) => {
      listener = fn
      return () => (listener = () => {})
    },
    token: () => storage.get(`${ORIGIN}_jwt_token`),
    signIn(userId, lasts) {
      const token = tokenFor(userId, lasts)
      storage.set(`${ORIGIN}_username`, userId)
      storage.set(`${ORIGIN}_jwt_token`, token)
      storage.set(`${ORIGIN}_jwt_token_expires`, inSeconds() + (lasts ?? 7 * 24 * HOUR))
      listener({ key: `${ORIGIN}_jwt_token` })
      return token
    },
    signOut() {
      values.clear()
      listener({ key: null })
    },
  }
  return storage
}

function setup(route = () => json(200, {}), { lasts, ...options } = {}) {
  const storage = sharedStorage()
  const token = storage.signIn('user-1', lasts)
  const fetch = fakeFetch(route)
  const cookies = []
  const events = []
  const session = createSession({
    origin: ORIGIN,
    fetch,
    storage,
    watchStorage: storage.watch,
    setCookie: (c) => cookies.push(c),
    locks: undefined,
    ...options,
  })
  for (const type of ['expired', 'user-changed', 'resumed'])
    session.on(type, (p) => events.push(p ? `${type} ${p.userId}` : type))
  return { session, storage, token, fetch, cookies, events }
}

const bearer = (call) => call.headers.get('Authorization')
const answerFor = (userId) => () =>
  json(200, { username: 'renamed', token: tokenFor(userId), expires: inSeconds() + 7 * 24 * HOUR })
// Refuses the tokens given to it.
const refusing = (status, body) => {
  const refused = new Set()
  const route = (call) => (refused.has(bearer(call)?.slice(7)) ? json(status, body ?? {}) : json(200, { fine: true }))
  return Object.assign(route, { refused })
}
const flush = () => vi.advanceTimersByTimeAsync(0)

describe('session', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-25T10:00:00Z') }))
  afterEach(() => vi.useRealTimers())

  it('sends the token of the Hub and binds to its user', async () => {
    const { session, token, fetch } = setup()

    await session.authorizedFetch('/a', { headers: { 'X-Upload-Id': 'abc' } })

    expect(bearer(fetch.calls[0])).toBe(`Bearer ${token}`)
    expect(fetch.calls[0].headers.get('X-Upload-Id')).toBe('abc')
    expect(session.userId).toBe('user-1')
    expect(session.boundUserId).toBe('user-1')
  })

  it.each([
    ['a 401', 401, {}],
    ['an ended session', 403, { sessionEnded: true }],
  ])('pauses at %s until there is a new token', async (_name, status, body) => {
    const route = refusing(status, body)
    const { session, storage, token, events } = setup(route)
    session.start()
    route.refused.add(token)
    let answer

    session.authorizedFetch('/a').then((r) => (answer = r))
    await flush()

    expect([session.paused, events, answer]).toEqual([true, ['expired'], undefined])
    storage.signIn('user-1')
    await flush()
    expect([session.paused, events, answer.status]).toEqual([false, ['expired', 'resumed'], 200])
  })

  it('tries the same token again on continue()', async () => {
    const route = refusing(401)
    const { session, token, events, fetch } = setup(route)
    route.refused.add(token)
    const request = session.authorizedFetch('/a')
    await flush()

    session.continue()
    await flush()
    expect(events).toEqual(['expired', 'resumed', 'expired'])

    route.refused.clear()
    session.continue()
    expect((await request).status).toBe(200)
    expect(fetch.calls).toHaveLength(3)
  })

  it('takes the newer token of another tab for a request refused meanwhile', async () => {
    let storage
    const made = setup((call) => {
      if (bearer(call) !== `Bearer ${made.token}`) return json(200, {})
      storage.signIn('user-1')
      return json(401, {})
    })
    storage = made.storage

    expect((await made.session.authorizedFetch('/a')).status).toBe(200)
    expect(made.events).toEqual([])
  })

  it('holds the requests while another user is signed in, or none', async () => {
    const { session, storage, events, fetch } = setup()
    session.start()

    storage.signOut()
    storage.signIn('user-2')
    const request = session.authorizedFetch('/a')
    await flush()
    expect(fetch.calls).toHaveLength(0)
    expect(events).toEqual(['user-changed null', 'user-changed user-2'])
    expect(session.continue()).toBe(false)

    const token = storage.signIn('user-1')
    await request
    expect(bearer(fetch.calls[0])).toBe(`Bearer ${token}`)
    expect(events.at(-1)).toBe('resumed')
  })

  it('does not send for another user than the one it was made for', async () => {
    const { session, fetch } = setup(undefined, { userId: 'user-9' })

    await expect(session.authorizedFetch('/a', {}, { wait: false })).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(fetch.calls).toHaveLength(0)
  })

  it.each([
    ['the caller cancels', (s, cancel) => cancel.abort(), { name: 'AbortError' }],
    ['the session is stopped', (s) => s.stop(), { kind: 'unauthorized' }],
  ])('ends a waiting request when %s', async (_name, end, error) => {
    const { session, storage } = setup()
    storage.signOut()
    const cancel = new AbortController()
    const request = session.authorizedFetch('/a', { signal: cancel.signal })

    end(session, cancel)

    await expect(request).rejects.toMatchObject(error)
  })

  it('renews the token every hour and writes the keys and the cookie of the Hub', async () => {
    const { session, storage, token, fetch, cookies } = setup(answerFor('user-1'))
    session.start()

    await vi.advanceTimersByTimeAsync(HOUR * 1000)

    expect(fetch.calls.map((c) => [c.method, c.url, bearer(c)])).toEqual([
      ['POST', '/users/authenticate/refresh', `Bearer ${token}`],
    ])
    expect(storage.token()).not.toBe(token)
    expect(storage.get(`${ORIGIN}_username`)).toBe('renamed')
    expect(Number(storage.get(`${ORIGIN}_jwt_token_expires`))).toBe(inSeconds() + 7 * 24 * HOUR)
    expect(cookies[0]).toMatch(new RegExp(`^jwtToken=${storage.token()};expires=.*;path=/;SameSite=Strict;Secure$`))
    session.stop()
  })

  it('renews before the end of a token that ends soon', async () => {
    const { session, fetch } = setup(answerFor('user-1'), { lasts: 600 })
    session.start()

    await vi.advanceTimersByTimeAsync(300_000)

    expect(fetch.calls).toHaveLength(1)
    session.stop()
  })

  it('tries again soon after a failed renewal and says when the token ran out', async () => {
    const { session, events, fetch } = setup(noAnswer, { lasts: 600 })
    session.start()

    await vi.advanceTimersByTimeAsync(600_000)

    expect(fetch.calls.length).toBeGreaterThan(3)
    expect(events).toEqual(['expired'])
  })

  it.each([
    ['a sign-out', (storage) => storage.signOut(), 'user-1', null],
    ['another user', (storage) => storage.signIn('user-2'), 'user-1', 'user-2'],
    ['a token of another tab', (storage) => storage.signIn('user-1'), 'user-1', 'user-1'],
  ])('drops the answer of a renewal after %s', async (_name, meanwhile, _bound, signedIn) => {
    let release
    const { session, storage, cookies } = setup(
      () => new Promise((resolve) => (release = () => resolve(answerFor('user-1')()))),
    )
    const renewal = session.refresh()
    await flush()
    meanwhile(storage)
    const left = storage.token()

    release()

    expect(await renewal).toBe(false)
    expect(storage.token()).toBe(left)
    expect(session.userId).toBe(signedIn)
    expect(cookies).toEqual([])
  })

  it('stops at a refused renewal without signing the Hub out', async () => {
    const { session, token, storage, events } = setup(() => json(401, {}))

    expect(await session.refresh()).toBe(false)
    expect(events).toEqual(['expired'])
    expect(storage.token()).toBe(token)
  })

  it('leaves the renewal to the tab that holds the lock', async () => {
    const locks = { request: (_name, _options, work) => work(null) }
    const { session, fetch } = setup(answerFor('user-1'), { locks })

    expect(await session.refresh()).toBe(false)
    expect(fetch.calls).toHaveLength(0)
  })
})
