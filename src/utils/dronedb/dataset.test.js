import { describe, it, expect } from 'vitest'
import { createDatasetClient } from './dataset.js'
import { fakeApi, json } from './fakeRegistry.testutil.js'

const client = (route) => {
  const fake = fakeApi(route)
  return { ...fake, dataset: createDatasetClient({ api: fake.api, org: 'acme', ds: 'quarry' }) }
}

describe('dataset client', () => {
  it.each([
    ['f/a*.jpg', { path: 'f/a*.jpg', hash: 'h', size: 4 }],
    ['f/none.jpg', null],
  ])('looks up %s by its name in its folder', async (path, entry) => {
    const { dataset, fetch } = client(() =>
      json(200, [
        { path: 'f/ab.jpg', hash: 'x', size: 1 },
        { path: 'f/a*.jpg', hash: 'h', size: 4 },
      ]),
    )

    expect(await dataset.entry(path)).toEqual(entry)
    expect(fetch.calls[0].url).toBe('/orgs/acme/ds/quarry/search')
    expect(Object.fromEntries(fetch.calls[0].body)).toEqual({
      query: path.slice(2),
      path: 'f',
      recursive: 'false',
    })
  })

  it.each([
    ['the owner', 'u1', 'u1', { total: 100, used: 30 }, { known: true, free: 70 }],
    ['an owner over the limit', 'u1', 'u1', { total: 100, used: 130 }, { known: true, free: 0 }],
    ['an owner without a limit', 'u1', 'u1', { total: null, used: 30 }, { known: true, free: null }],
    ['another user', 'u2', 'u1', null, { known: false }],
  ])('tells the free storage to %s', async (_name, userId, owner, storage, expected) => {
    const { dataset, fetch } = client(({ url }) =>
      json(200, url === '/users/storage' ? storage : { slug: 'acme', owner }),
    )

    expect(await dataset.freeQuota(userId)).toEqual(expected)
    expect(fetch.calls).toHaveLength(storage ? 2 : 1)
  })
})
