import { describe, it, expect } from 'vitest'
import { createDepthVram } from './depthVram.js'
import { LOSS_WINDOW_MS } from '../../core/vramPlan.js'

const MiB = 2 ** 20
const map = { width: 4000, height: 3000, tileOverlap: 64, sources: 10, acmh: true, prior: true, geom: true }

function start({ gpu = { vramBytes: 8192 * MiB }, limits = {} } = {}) {
  const bk = { backend: 'gpu', limits }
  const events = []
  let at = 1
  const vram = createDepthVram({ bk, gpu, map, tilePx: 0, emit: (ev, [a]) => events.push([ev, a]), now: () => at })
  vram.fit()
  return { bk, vram, events, later: (ms) => (at += ms) }
}

describe('createDepthVram', () => {
  it.each([
    ['whole maps where they fit', {}, 0, 'gpu'],
    ['smaller tiles under a small binding', { limits: { maxStorageBufferBindingSize: 128 * MiB } }, 1024, 'gpu'],
    ['smaller tiles on a small card', { gpu: { vramBytes: 1024 * MiB } }, 2048, 'gpu'],
    ['the CPU where no tile fits', { gpu: { vramBytes: 8 * MiB } }, 0, undefined],
  ])('takes %s', (_, given, tile, backend) => {
    const { vram, bk } = start(given)
    expect([vram.tilePx, bk.backend]).toEqual([tile, backend])
  })

  it('halves the limit at a lost device, once for the maps under way, not at a second loss soon after', () => {
    const { bk, vram, later, events } = start({ gpu: { vramBytes: 2048 * MiB } })
    const loss = {}
    expect([vram.lost({ loss }), vram.lost({ loss }), vram.vramBytes]).toEqual([true, true, 1024 * MiB])
    expect(vram.tilePx).toBe(2048)
    later(1000)
    expect(vram.lost({ loss: {} })).toBe(false)
    expect(bk.backend).toBeUndefined()
    expect(vram.vramBytes).toBe(1024 * MiB)
    later(LOSS_WINDOW_MS)
    expect(vram.lost({ loss: {} })).toBe(true)
    expect(events.filter(([ev]) => ev === 'gpuLoss').map(([, e]) => e.vramBytes)).toEqual([1024 * MiB, null, 512 * MiB])
  })
})
