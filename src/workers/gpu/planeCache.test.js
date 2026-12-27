import { describe, it, expect } from 'vitest'
import { createPlaneCache } from './planeCache.js'

const plane = () => {
  const p = { destroyed: false, destroy: () => (p.destroyed = true) }
  return p
}

describe('createPlaneCache', () => {
  it('makes a plane once and destroys the least recently used to stay within its limit', () => {
    const cache = createPlaneCache()
    cache.start(20)
    const device = {}
    const [a, b, c] = [[1], [2], [3]]
    cache.newCall(device)
    const onGpu = cache.get(a, 10, plane)
    const second = cache.get(b, 10, plane)
    cache.newCall(device)
    expect(cache.get(a, 10, plane)).toBe(onGpu)
    cache.get(c, 10, plane)
    expect(second.destroyed).toBe(true)
    expect(onGpu.destroyed).toBe(false)
    expect(cache.bytes).toBe(20)
  })

  it('keeps what the current call took, and holds nothing past its limit or on another device', () => {
    const cache = createPlaneCache()
    cache.start(10)
    cache.newCall({})
    const first = cache.get([1], 10, plane)
    expect(cache.get([2], 10, plane)).toBe(null)
    expect(first.destroyed).toBe(false)
    cache.newCall({})
    expect(first.destroyed).toBe(true)
    cache.start(0)
    expect(cache.get([3], 1, plane)).toBe(null)
  })
})
