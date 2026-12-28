import { describe, it, expect, vi } from 'vitest'
import { cameraParts, dropArrays, letGoSince } from './heldArrays.js'

describe('what a hidden 3D view keeps of a cloud that lets its arrays go', () => {
  const pos = new Float32Array(3)
  const points = {}
  const sparse = { id: 's', kind: 'sparse', cameras: new Map([['a', {}]]), points, pos }
  // A dense cloud has a map of cameras too, an empty one.
  const dense = { id: 'd', kind: 'dense', cameras: new Map(), pos, col: new Uint8Array(3) }
  const released = { id: 'd', kind: 'dense', cameras: dense.cameras, pos: null }

  it('keeps the cameras and tie points alone for the camera colours', () => {
    expect(cameraParts([sparse, dense])).toEqual([{ cameras: sparse.cameras, points }])
  })

  it('finds the clouds that let their arrays go', () => {
    expect(letGoSince([sparse, released], [sparse, dense])).toEqual([released])
    expect(letGoSince([released], [released])).toEqual([])
  })

  it('drops their layers and keeps their records without arrays', () => {
    const layers = new Map([
      ['s', { source: sparse }],
      ['d', { source: dense }],
    ])
    const drop = vi.fn()
    const kept = dropArrays([sparse, dense], layers, [released], drop)
    expect(kept).toEqual([sparse, released])
    expect([...layers.keys()]).toEqual(['s'])
    expect(drop).toHaveBeenCalledWith({ source: dense })
  })
})
