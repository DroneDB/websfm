import { describe, expect, it } from 'vitest'
import { answerFromInput, filesFromDisk } from './diskPhotos.js'

const fakeWindow = (files) => ({
  document: { getElementById: () => ({ files }) },
  fetch: async (url) => ({ downloaded: url }),
})

describe('photos of a run from disk', () => {
  it('answers each URL with its file under its type, and downloads the rest', async () => {
    const win = fakeWindow([new Blob(['a']), new Blob(['bb'])])
    const list = [
      { url: 'http://h/__bench_data/one.jpg', type: 'image/jpeg' },
      { url: 'http://h/__bench_data/two.tif', type: 'image/tiff' },
    ]
    answerFromInput({ id: 'x', list }, win)
    const blob = await (await win.fetch(list[1].url)).blob()
    expect([blob.type, await blob.text()]).toEqual(['image/tiff', 'bb'])
    expect(await win.fetch('http://h/other')).toEqual({ downloaded: 'http://h/other' })
  })

  it('does not pair files with URLs when the input lacks one', () => {
    const list = [
      { url: 'a', type: '' },
      { url: 'b', type: '' },
    ]
    expect(() => answerFromInput({ id: 'x', list }, fakeWindow([new Blob()]))).toThrow('1 of 2')
  })

  it.each([
    ['takes the files', async () => {}, { source: 'disk' }],
    [
      'refuses them',
      async () => {
        throw new Error('no local files\nmore')
      },
      { source: 'download', reason: 'no local files' },
    ],
  ])('says how the page got them when the browser %s', async (_, setInputFiles, said) => {
    const page = { evaluate: async () => {}, setInputFiles }
    expect(await filesFromDisk(page, 'x', [{ url: 'a', path: '/a', type: '' }])).toEqual(said)
  })
})
