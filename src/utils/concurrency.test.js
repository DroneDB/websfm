import { describe, expect, it } from 'vitest'
import { mapConcurrent } from './concurrency.js'

describe('mapConcurrent', () => {
  it('preserves order and caps in-flight work', async () => {
    let active = 0
    let peak = 0
    const result = await mapConcurrent([4, 3, 2, 1], 2, async (value) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, value))
      active--
      return value * 2
    })
    expect(result).toEqual([8, 6, 4, 2])
    expect(peak).toBe(2)
  })

  it('names the lane of each, which runs one at a time', async () => {
    const busy = new Set()
    const lanes = await mapConcurrent([3, 1, 2, 1, 1], 3, async (value, _index, lane) => {
      expect(busy.has(lane)).toBe(false)
      busy.add(lane)
      await new Promise((resolve) => setTimeout(resolve, value))
      busy.delete(lane)
      return lane
    })
    expect(lanes.slice(0, 3)).toEqual([0, 1, 2])
    expect(Math.max(...lanes)).toBe(2)
  })

  it('rejects when a worker rejects', async () => {
    await expect(
      mapConcurrent([1, 2, 3], 2, async (value) => {
        if (value === 2) throw new Error('failed')
        return value
      }),
    ).rejects.toThrow('failed')
  })

  it('rejects with the first error once what is in flight has ended, and begins nothing more', async () => {
    const begun = [],
      ended = []
    const run = mapConcurrent(['slow', 'first', 'second', 'never'], 3, async (value, i) => {
      begun.push(i)
      // Long after the first error could have reached the caller.
      if (value === 'slow') for (let turn = 0; turn < 50; turn++) await null
      ended.push(i)
      if (value !== 'slow') throw new Error(value)
    })
    await expect(run.finally(() => ended.push('told'))).rejects.toThrow('first')
    expect(begun).toEqual([0, 1, 2])
    expect(ended).toEqual([1, 2, 0, 'told'])
  })
})
