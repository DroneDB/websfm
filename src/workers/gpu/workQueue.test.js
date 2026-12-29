import { describe, expect, it } from 'vitest'
import { createWorkQueue } from './workQueue.js'

describe('the work a GPU is given ahead', () => {
  // A queue whose GPU does one unit a millisecond, unless a test lets it take longer.
  const setUp = (limitMs = 100, options = {}) => {
    let clock = 0
    const queue = createWorkQueue({ limitMs, now: () => clock, ...options })
    const entered = []
    const ask = (name, units, options) => {
      const place = queue.enter(units, options)
      if (!(place instanceof Promise)) entered.push([name, place])
      else place.then((given) => entered.push([name, given]))
    }
    const names = async () => (await Promise.resolve(), entered.map(([name]) => name))
    const answer = async (name, ms) => {
      await Promise.resolve() // one that waited is in by then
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
    await answer('a', 40)
    expect(await names()).toEqual(['a', 'b', 'c'])
    expect(place('c').alone).toBe(false)
    await answer('b', 40)
    expect(await names()).toEqual(['a', 'b', 'c', 'd'])
    expect(queue.speed()).toBe(1)
  })

  it('follows a GPU that gets slower, and counts no time in which it had nothing to do', async () => {
    const { ask, names, answer, wait, queue } = setUp()
    ask('a', 40)
    await answer('a', 40)
    wait(10_000)
    ask('b', 60)
    ask('c', 20)
    await answer('b', 260) // the two took 300 ms for 100 units
    expect(queue.speed()).toBeCloseTo(1 / 3)
    ask('d', 20)
    expect(await names()).toEqual(['a', 'b', 'c'])
  })

  it('is not misled by answers that a browser hands over together, nor by its first ones', async () => {
    const { ask, names, answer, queue } = setUp(100_000)
    ask('a', 1000)
    for (let k = 0; k < 6; k++) ask(`b${k}`, 1000)
    await answer('a', 1)
    // The speed looks like 1000 a millisecond: four times what was answered, and no more.
    expect(await names()).toEqual(['a', 'b0', 'b1', 'b2', 'b3'])
    let onIt = ['b0', 'b1', 'b2', 'b3', 'b4', 'b5']
    for (let round = 0; round < 8; round++) {
      const next = [0, 1, 2, 3].map((k) => `${round}-${k}`)
      for (const name of next) ask(name, 10_000)
      // A second for each unit of a thousand, all of it before the first answer.
      for (const [k, name] of onIt.entries()) await answer(name, k ? 0 : round ? 40_000 : 6000)
      onIt = next
    }
    expect(queue.speed()).toBeLessThan(1.5)
  })

  it('gives a call that is longer than the limit the GPU for itself, in portions of the limit', async () => {
    const { ask, names, answer, place, wait } = setUp()
    ask('a', 40)
    await answer('a', 40)
    ask('long', 250)
    ask('b', 10)
    expect(await names()).toEqual(['a', 'long'])
    const waits = []
    for (let k = 0; k < 4; k++) await place('long').portion(50, async () => (waits.push(k), wait(100)))
    expect(waits).toEqual([1, 3])
    await answer('long', 50)
    expect(await names()).toEqual(['a', 'long', 'b'])
  })

  it('lets a call that asks for it run apart from all others, before those that wait', async () => {
    const { ask, names, answer } = setUp()
    ask('a', 40)
    await answer('a', 40)
    ask('b', 60)
    ask('c', 60)
    ask('again', 1, { apart: true })
    ask('d', 1)
    expect(await names()).toEqual(['a', 'b'])
    await answer('b', 60)
    expect(await names()).toEqual(['a', 'b', 'again'])
    await answer('again', 1)
    expect(await names()).toEqual(['a', 'b', 'again', 'c', 'd'])
  })

  it('cuts the work into pieces by the speed, half as long for a GPU that was lost or left work out', async () => {
    const { ask, names, answer, queue } = setUp()
    expect(queue.piece(7)).toBe(7)
    ask('a', 80)
    await answer('a', 80)
    expect(queue.piece(7)).toBe(200)
    queue.beCareful()
    expect(queue.piece(7)).toBe(100)
    // And nothing waits behind a call, however short.
    ask('b', 1)
    ask('c', 1)
    expect(await names()).toEqual(['a', 'b'])
  })

  it('lets the pieces of a fast GPU grow with care too, in a browser that answers late', async () => {
    // A thousand units a millisecond, and 100 ms until the browser says so.
    const { ask, answer, place, wait, queue } = setUp(5000, { careful: true, waitMs: 100 })
    const pieces = []
    for (let k = 0; k < 12; k++) {
      pieces.push(queue.piece(1000))
      ask(`${k}`, 2 * pieces[k])
      await place(`${k}`).portion(pieces[k], async () => wait(100 + pieces[k] / 1000))
      await answer(`${k}`, 100 + pieces[k] / 1000)
    }
    expect(pieces.every((units, k) => !k || units >= pieces[k - 1])).toBe(true)
    expect(pieces.at(-1)).toBeGreaterThan(50_000)
    // Never above what the GPU does in the time of a piece, nor four times the one before.
    expect(pieces.at(-1)).toBeLessThanOrEqual(110_000)
    expect(Math.max(...pieces.slice(1).map((units, k) => units / pieces[k]))).toBeLessThanOrEqual(4)
  })

  // An answer at the browser's next tick says little of how long the work took: 84 ms of it look
  // like a tenth of the 100 ms here.
  it('cuts no long piece after a first answer that the wait of the browser hides', async () => {
    const { ask, answer, queue } = setUp(5000, { waitMs: 100 })
    const tick = (ms) => Math.ceil(ms / 100) * 100
    ask('first', 84)
    await answer('first', tick(84))
    const pieces = []
    for (let k = 0; k < 6; k++) {
      pieces.push(queue.piece(84))
      ask(`${k}`, pieces[k])
      await answer(`${k}`, tick(pieces[k]))
    }
    // Well below what makes a driver reset a GPU, and soon the 200 ms that are meant.
    expect(pieces[0]).toBeLessThanOrEqual(4 * 84)
    expect(pieces.at(-1)).toBeGreaterThan(150)
    expect(pieces.at(-1)).toBeLessThan(300)
  })

  it('learns the speed of each kernel, and has one of them on the GPU at a time', async () => {
    const { ask, names, answer, place, queue } = setUp()
    ask('bytes', 80, { of: 'bytes' })
    await answer('bytes', 80)
    ask('more bytes', 60, { of: 'bytes' })
    // Four times as slow, which nobody knows yet: by itself, once the bytes are done.
    for (const name of ['f1', 'f2', 'f3', 'f4']) ask(name, 20, { of: 'floats' })
    expect(await names()).toEqual(['bytes', 'more bytes'])
    await answer('more bytes', 60)
    expect(await names()).toEqual(['bytes', 'more bytes', 'f1'])
    expect(place('f1').alone).toBe(true)
    expect(queue.piece(7, 'floats')).toBe(7)
    await answer('f1', 80)
    // The limit of 100 ms is 25 of their units.
    expect(await names()).toEqual(['bytes', 'more bytes', 'f1', 'f2'])
    expect([queue.speed('bytes'), queue.speed('floats')]).toEqual([1, 0.25])
  })

  it('learns nothing from a call that was not answered', () => {
    const { ask, place, queue } = setUp()
    ask('a', 40)
    place('a').leave(false)
    expect(queue.speed()).toBeNull()
  })
})
