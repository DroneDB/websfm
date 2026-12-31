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
    ['a kept detail, whatever the facts', { kept: 'low', memory: false }, 'low', 'kept', null],
  ])('%s', (_, facts, detail, reason, other) => {
    const got = pickDepthDetail(facts)
    expect(got).toMatchObject({ detail, reason })
    expect(otherDetail(got)).toBe(other)
  })
})

describe('keptDetail', () => {
  it.each([
    ['the kept one', ['high', 'medium'], 'high'],
    ['that of the maps of a project that kept none', [undefined, 'low'], 'low'],
    ['none for a project with neither', [null, null], null],
    ['that of maps of its size', [null, 'medium', 1 / 16], 'medium'],
    ['none for maps of a size set by hand', [null, 'medium', 0.4], null],
  ])('%s', (_, given, detail) => expect(keptDetail(...given)).toBe(detail))
})
