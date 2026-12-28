import { describe, it, expect } from 'vitest'
import { createDepthVram } from './depthVram.js'
import { LOSS_WINDOW_MS } from '../../core/vramPlan.js'

const MiB = 2 ** 20
const map = {
  sizes: [{ width: 4000, height: 3000 }],
  tileOverlap: 64,
  sources: 10,
  acmh: true,
  prior: true,
  geom: true,
}

function start({ gpu = { vramBytes: 8192 * MiB }, limits = {}, holds } = {}) {
  const bk = { backend: 'gpu', limits, gpuFallbacks: 0 }
  const events = []
  let at = 1
  const vram = createDepthVram({
    bk,
    gpu,
    map: { ...map, holds },
    tilePx: 0,
    emit: (ev, [a]) => events.push([ev, a]),
    now: () => at,
  })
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
    const { vram, bk, events } = start(given)
    expect([vram.tilePx, bk.backend]).toEqual([tile, backend])
    // The page says that the maps change.
    const told = events.filter(([ev]) => ev === 'depthTiles').map(([, e]) => e.tilePx)
    expect(told).toEqual(tile ? [tile] : [])
    // And that the run left the GPU, where no tile fits.
    expect(events.filter(([ev]) => ev === 'leftGpu').map(([, cause]) => cause)).toEqual(backend ? [] : ['too-small'])
  })

  it('leaves the GPU for the lost device where half of its memory holds no tile', () => {
    const { vram, bk, events } = start({ gpu: { vramBytes: 120 * MiB } })
    expect([vram.lost({ loss: {} }), bk.backend, bk.gpuFallbacks]).toEqual([true, undefined, 1])
    expect(events.filter(([ev]) => ev === 'leftGpu')).toEqual([['leftGpu', 'device-lost']])
  })

  it('takes no tile in which the maps do not fit the memory budget', () => {
    const holds = (tile) => tile < 1024
    const { vram } = start({ gpu: { vramBytes: 1024 * MiB }, holds })
    expect(vram.tilePx).toBe(768)
  })

  it('halves the limit at a lost device, once for the maps under way, not at a second loss soon after', () => {
    const { vram, later, events } = start({ gpu: { vramBytes: 2048 * MiB } })
    const loss = {}
    const { plan } = vram
    expect([vram.lost({ loss }), vram.lost({ loss }), vram.vramBytes]).toEqual([true, true, 1024 * MiB])
    expect(vram.tilePx).toBe(2048)
    // One plan for both, of no device yet, whose calls have the GPU to themselves.
    expect(vram.plan).toEqual({ state: null, alone: true })
    expect(vram.plan).not.toBe(plan)
    later(1000)
    const second = vram.plan
    expect(vram.lost({ loss: {} })).toBe(false)
    // A map that still tries the GPU is not held to the device that is gone.
    expect(vram.plan).toEqual({ state: null, alone: true })
    expect(vram.plan).not.toBe(second)
    expect(vram.vramBytes).toBe(1024 * MiB)
    later(LOSS_WINDOW_MS)
    expect(vram.lost({ loss: {} })).toBe(true)
    expect(events.filter(([ev]) => ev === 'gpuLoss').map(([, e]) => e.vramBytes)).toEqual([1024 * MiB, null, 512 * MiB])
  })

  // The size at which the measurement ended is no limit, but the GPU surely has it.
  it.each([
    ['what the computer has at least', { atLeastBytes: 8192 * MiB }, 0, 4096],
    ['all that the run planned', {}, 4000 * MiB, 2000],
  ])('halves %s where no limit is known', (_, gpu, plannedBytes, mib) => {
    const { vram } = start({ gpu: { vramBytes: null, ...gpu } })
    vram.plannedBytes = plannedBytes
    expect([vram.lost({ loss: {} }), vram.vramBytes, vram.tilePx]).toEqual([true, mib * MiB, 0])
  })
})
