import { describe, it, expect } from 'vitest'
import { chunkSessionUrl, commitUrl, downloadUrl, hubFolderLink, organizationUrl } from './urls.js'

describe('addresses', () => {
  it.each([
    [downloadUrl('acme', 'quarry', 'a b/c#?%&.jpg'), '/orgs/acme/ds/quarry/download/a%20b/c%23%3F%25%26.jpg'],
    [downloadUrl('o g', 'd?s', '%2e%2e'), '/orgs/o%20g/ds/d%3Fs/download/%252e%252e'],
    [commitUrl('acme', 'quarry', 'f-1'), '/orgs/acme/ds/quarry/obj/chunk/f-1/commit'],
    [organizationUrl('acme'), '/orgs/acme'],
    [hubFolderLink('acme', 'quarry'), '/r/acme/quarry'],
    [hubFolderLink('acme', 'quarry', 'run 1/a+b'), '/r/acme/quarry/files/run%201/a%2Bb'],
  ])('encodes each name: %s', (url, expected) => {
    expect(url).toBe(expected)
  })

  it.each([
    () => downloadUrl('acme', 'quarry', '../secret'),
    () => downloadUrl('acme', 'quarry', '/a'),
    () => downloadUrl('acme', 'quarry', ''),
    () => downloadUrl('acme', '..', 'a'),
    () => organizationUrl('a/b'),
    () => chunkSessionUrl('acme', 'quarry', '.'),
    () => hubFolderLink('acme', 'quarry', 'a//b'),
  ])('refuses a name that leaves its place: %s', (build) => {
    expect(build).toThrow(/^Unsafe /)
  })
})
