import { describe, expect, it } from 'vitest'
import { createWorkQueue } from './workQueue.js'

describe('the work a GPU is given ahead', () => {
  // A queue whose GPU does one unit a millisecond, unless a test lets it take longer.
  const setUp = () => {
    let clock = 0
    const queue = createWorkQueue({ limitMs: 100, now: () => clock })
    const entered = []
    const ask = (name, units, options) => {
      const place = queue.enter(units, options)
      if (!(place instanceof Promise)) entered.push([name, place])
      else place.then((given) => entered.push([name, given]))
    }
    const names = async () => (await Promise.resolve(), entered.map(([name]) => name))
    const answer = (name, ms) => {
      clock += ms
      entered.find(([n]) => n === name)[1].leave(true)
    }
    return {
      queue,
      ask,
      names,
      answer,
      place: (name) => entered.find(([n]) => n === name)[1],
      wait: (ms) => (clock += ms),
    }
  }

  it('lets one call in until the speed is known, then as much as the limit holds, in their order', async () => {
    const { ask, names, answer, place, queue } = setUp()
    for (const name of ['a', 'b', 'c', 'd']) ask(name, 40)
    expect(await names()).toEqual(['a'])
    expect(place('a').alone).toBe(true)
    answer('a', 40)
    expect(await names()).toEqual(['a', 'b', 'c'])
    expect(place('c').alone).toBe(false)
    answer('b', 40)
    expect(await names()).toEqual(['a', 'b', 'c', 'd'])
    expect(queue.speed()).toBe(1)
  })

  it('follows a GPU that gets slower, and counts no time in which it had nothing to do', async () => {
    const { ask, names, answer, wait, queue } = setUp()
    ask('a', 40)
    answer('a', 40)
    wait(10_000)
    ask('b', 60)
    ask('c', 20)
    answer('b', 260) // the two took 300 ms for 100 units
    expect(queue.speed()).toBeCloseTo(1 / 3)
    ask('d', 20)
    expect(await names()).toEqual(['a', 'b', 'c'])
  })

  it('gives a call that is longer than the limit the GPU for itself, in portions of the limit', async () => {
    const { ask, names, answer, place, wait } = setUp()
    ask('a', 40)
    answer('a', 40)
    ask('long', 250)
    ask('b', 10)
    expect(await names()).toEqual(['a', 'long'])
    const waits = []
    for (let k = 0; k < 4; k++) await place('long').portion(50, async () => (waits.push(k), wait(100)))
    expect(waits).toEqual([1, 3])
    answer('long', 50)
    expect(await names()).toEqual(['a', 'long', 'b'])
  })

  it('lets a call that asks for it run apart from all others, before those that wait', async () => {
    const { ask, names, answer } = setUp()
    ask('a', 40)
    answer('a', 40)
    ask('b', 60)
    ask('c', 60)
    ask('again', 1, { apart: true })
    ask('d', 1)
    expect(await names()).toEqual(['a', 'b'])
    answer('b', 60)
    expect(await names()).toEqual(['a', 'b', 'again'])
    answer('again', 1)
    expect(await names()).toEqual(['a', 'b', 'again', 'c', 'd'])
  })

  it('learns nothing from a call that was not answered', () => {
    const { ask, place, queue } = setUp()
    ask('a', 40)
    place('a').leave(false)
    expect(queue.speed()).toBeNull()
  })
})
