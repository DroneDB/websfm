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
    emit: (ev, args) => events.push([ev, ...args]),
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
    expect(events.filter(([ev]) => ev === 'leftGpu')).toEqual([['leftGpu', 'device-lost', false]])
  })

  it('takes no tile in which the maps do not fit the memory budget', () => {
    const holds = (tile) => tile < 1024
    const { vram } = start({ gpu: { vramBytes: 1024 * MiB }, holds })
    expect(vram.tilePx).toBe(768)
  })

  const leftOf = (events) => events.filter(([ev]) => ev === 'leftGpu').map(([, ...args]) => args)
  const limitsOf = (events) => events.filter(([ev]) => ev === 'gpuLoss').map(([, e]) => e.vramBytes)

  it('halves the limit at a lost device, once for the maps under way, and leaves the GPU at a second loss soon after', () => {
    const { vram, bk, later, events } = start({ gpu: { vramBytes: 2048 * MiB } })
    const loss = {}
    const { plan } = vram
    expect([vram.lost({ loss }), vram.lost({ loss }), vram.vramBytes]).toEqual([true, true, 1024 * MiB])
    expect(vram.tilePx).toBe(2048)
    // One plan for both, of no device yet, whose calls have the GPU to themselves.
    expect(vram.plan).toEqual({ state: null, alone: true })
    expect(vram.plan).not.toBe(plan)
    later(1000)
    const second = {}
    // Computed again on the CPU, at once; the run waits for a GPU, then within half again.
    expect([vram.lost({ loss: second }), vram.lost({ loss: second }), bk.backend]).toEqual([true, true, undefined])
    expect([leftOf(events), limitsOf(events), bk.gpuFallbacks]).toEqual([
      [['device-lost', true]],
      [1024 * MiB, 512 * MiB],
      1,
    ])
  })

  // Maps under way when the browser gives no new device: their errors name no loss.
  it('halves no further where the browser gives no new device after a loss: the run waits', () => {
    const { vram, bk, later, events } = start({ gpu: { vramBytes: 2048 * MiB } })
    const loss = {}
    vram.lost({ loss })
    vram.lost({ loss })
    later(1000)
    expect([vram.lost({}), vram.lost({}), bk.backend, bk.gpuFallbacks]).toEqual([true, true, undefined, 1])
    expect([leftOf(events), limitsOf(events), vram.vramBytes]).toEqual([
      [['device-lost', true]],
      [1024 * MiB],
      1024 * MiB,
    ])
  })

  it('stays on the CPU after a loss of the GPU that the run came back to, however late', () => {
    const { vram, bk, later, events } = start({ gpu: { vramBytes: 1024 * MiB, returned: true } })
    later(LOSS_WINDOW_MS)
    expect([vram.lost({ loss: {} }), bk.backend]).toEqual([true, undefined])
    expect([leftOf(events), limitsOf(events)]).toEqual([[['device-lost', false]], [null]])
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
