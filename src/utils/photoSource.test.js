import { afterEach, expect, it, vi } from 'vitest'
import { photoBlob } from './photoSource.js'

afterEach(() => vi.unstubAllGlobals())

const gone = Object.assign(new Blob(['x']), { slice: () => new Blob([]) })
const unreadable = Object.assign(new Blob(['x']), {
  slice: () => ({ arrayBuffer: () => Promise.reject(new DOMException('', 'NotReadableError')) }),
})
const photo = new File(['photo'], 'a.jpg')

it('gives the stored file itself to the decoder, without a read of its bytes', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  expect(await photoBlob(photo)).toBe(photo)
  expect(fetch).not.toHaveBeenCalled()
})

it.each([
  ['a file that was deleted', gone, 200, /no longer be read/],
  ['a file the browser refuses to read', unreadable, 200, /no longer be read/],
  ['an address that has no photo', 'https://photos.test/a.jpg', 404, /HTTP 404/],
])('says that it cannot read %s, before a decode', async (_, source, status, message) => {
  vi.stubGlobal('fetch', async () => new Response('', { status }))
  await expect(photoBlob(source)).rejects.toThrow(message)
})
