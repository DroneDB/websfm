import { describe, expect, it } from 'vitest'
import { uniquePhotoNames } from './photoNames.js'

describe('uniquePhotoNames', () => {
  it.each([
    ['a name of its own', ['f1/a.jpg', 'f2/b.jpg'], [], ['a.jpg', 'b.jpg']],
    ['a shared file name', ['f1/a.jpg', 'f2/x/a.jpg'], [], ['f1_a.jpg', 'f2_x_a.jpg']],
    ['one at the top', ['a.jpg', 'f1/a.jpg'], [], ['a.jpg', 'f1_a.jpg']],
    ['letter case only', ['f1/A.JPG', 'f2/a.jpg'], [], ['f1_A.JPG', 'f2_a.jpg']],
    [
      'a file called like a built name',
      ['f1/a.jpg', 'f2/a.jpg', 'f1_a.jpg'],
      [],
      ['f1_a (2).jpg', 'f2_a.jpg', 'f1_a.jpg'],
    ],
    ['folders that join alike', ['a/b/c.jpg', 'a_b/c.jpg'], [], ['a_b_c.jpg', 'a_b_c (2).jpg']],
    ['a name already in the project', ['f1/a.jpg'], ['A.jpg'], ['f1_a.jpg']],
  ])('%s', (_what, paths, taken, expected) => {
    const names = uniquePhotoNames(paths, { taken })
    expect(paths.map((p) => names.get(p))).toEqual(expected)
    // The order the paths come in changes nothing.
    expect(uniquePhotoNames([...paths].reverse(), { taken })).toEqual(names)
  })
})
