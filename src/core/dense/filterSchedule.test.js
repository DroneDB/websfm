import { describe, it, expect } from 'vitest'
import { createFilterSchedule } from './filterSchedule.js'

describe('createFilterSchedule', () => {
  it('gives a map out once, when it and every view it reads are final', () => {
    const schedule = createFilterSchedule()
    const taken = () => schedule.take(8).map((r) => r.i)
    schedule.final(0, [1, 2])
    expect(taken()).toEqual([])
    schedule.final(2, [])
    expect(taken()).toEqual([2])
    schedule.final(1) // not to be judged, only a view of others
    expect(taken()).toEqual([0])
    expect(taken()).toEqual([])
  })

  it('gives out no more than asked, the earlier final first', () => {
    const schedule = createFilterSchedule()
    for (const i of [3, 1, 4]) schedule.final(i, [])
    expect(schedule.take(2).map((r) => r.i)).toEqual([3, 1])
    expect(schedule.take(2).map((r) => r.i)).toEqual([4])
  })
})
