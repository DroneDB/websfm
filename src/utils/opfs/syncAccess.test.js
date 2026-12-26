import { describe, it, expect } from 'vitest'
import v8 from 'node:v8'
import vm from 'node:vm'
import { openSyncAccess } from './syncAccess.js'

v8.setFlagsFromString('--expose-gc')
const collect = vm.runInNewContext('gc')

// As in Chrome: the answer reaches the promise only through the file handle.
function fakeFile() {
  let file = {
    createSyncAccessHandle() {
      return new Promise((resolve) => (this.answer = resolve))
    },
  }
  const ref = new WeakRef(file)
  const take = () => [file, (file = null)][0]
  return { take, answer: (value) => ref.deref()?.answer(value) }
}

describe('openSyncAccess', () => {
  it('gets its answer although nothing else holds the file handle', async () => {
    const { take, answer } = fakeFile()
    let got = null
    openSyncAccess(take()).then((h) => (got = h))
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      collect()
    }
    answer('handle')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(got).toBe('handle')
  })
})
