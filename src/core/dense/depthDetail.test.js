import { describe, expect, it } from 'vitest'
import { keptDetail, otherDetail, pickDepthDetail } from './depthDetail.js'
import { DENSE_TUNING } from '../tuning.js'

const most = DENSE_TUNING.depthHighMaxS

describe('pickDepthDetail', () => {
  it.each([
    // [case, facts, detail, reason, what is offered in its place]
    ['a quick High that fits', { seconds: 60 }, 'high', 'estimate', 'medium'],
    ['High at the longest time', { seconds: most }, 'high', 'estimate', 'medium'],
    ['High past it', { seconds: most + 1 }, 'medium', 'slow', 'high'],
    ['no estimate', {}, 'medium', 'noEstimate', 'high'],
    ['past the limits of the computer', { limits: false, seconds: 60 }, 'medium', 'limits', null],
    ['no memory for it', { memory: false, seconds: 60 }, 'medium', 'memory', null],
    ['no storage for it', { storage: false, seconds: 60 }, 'medium', 'storage', null],
    ['a kept detail, whatever the facts', { kept: 'high', memory: false }, 'high', 'kept', null],
  ])('%s', (_, facts, detail, reason, other) => {
    const got = pickDepthDetail(facts)
    expect(got).toMatchObject({ detail, reason })
    expect(otherDetail(got)).toBe(other)
  })
})

describe('keptDetail', () => {
  it.each([
    ['an automatic choice for this work', { detail: 'high', work: 'w' }, 'high'],
    ['none for other photos or another Region', { detail: 'high', work: 'v' }, null],
    ['none that Automatic does not take', { detail: 'low', work: 'w' }, null],
    ['none where nothing is kept', undefined, null],
  ])('%s', (_, record, detail) => expect(keptDetail(record, 'w')).toBe(detail))
})
