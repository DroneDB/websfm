import { describe, it, expect } from 'vitest'
import { createFirstPassRelease } from './depthRelease.js'

// The maps that the pass makes and the sources of each; 'k' is kept: read, and not made.
const reads = new Map([
  ['a', ['b', 'k']],
  ['b', ['a', 'c']],
  ['c', ['b']],
])

// A release whose moves end when `gate` does. `moved`: each call of `promote`, as it starts.
function releasing(gate = () => null) {
  const moved = []
  const release = createFirstPassRelease({
    reads,
    promote: (uuids, keys) => {
      moved.push(`${uuids.join()} ${keys.join()}`)
      return gate()
    },
  })
  return { ...release, moved }
}

describe('the planes of the first pass', () => {
  it('are replaced as soon as no map still to be made reads them, each once', async () => {
    const { release, moved } = releasing()
    for (const [stored, freed] of [
      [[], []],
      [['a'], ['a cost,nrm']], // b reads the depth of a
      [
        ['a', 'b'],
        ['b cost,nrm', 'a depth'],
      ], // c reads the depth of b
      [
        ['a', 'b', 'c'],
        ['c cost,nrm', 'b,c depth'],
      ],
      [['a', 'b', 'c'], []],
    ]) {
      moved.length = 0
      await release(stored)
      expect(moved, `stored: ${stored}`).toEqual(freed)
    }
  })

  // A run that is stopped waits for `settled`, so that no move goes on beside the next run.
  it('are moved one call after another, and settled only once all have ended', async () => {
    const ends = []
    const { release, settled, moved } = releasing(() => new Promise((end) => ends.push(end)))
    release(['a'])
    release(['a', 'b'])
    let done = false
    const all = settled().then(() => (done = true))
    for (const started of [1, 2, 3]) {
      await new Promise((turn) => setImmediate(turn))
      expect([moved.length, done]).toEqual([started, false])
      ends.shift()()
    }
    await all
    expect(done).toBe(true)
  })

  it('are taken again by the next call where a move failed', async () => {
    let fail = true
    const { release, moved } = releasing(() => (fail ? Promise.reject(new Error('full')) : null))
    await expect(release(['a'])).rejects.toThrow('full')
    fail = false
    await release(['a'])
    expect(moved).toEqual(['a cost,nrm', 'a cost,nrm'])
  })
})
