import { describe, it, expect, vi } from 'vitest'
import { makeOrthoOps } from './ortho.js'
import { RASTER_TUNING } from '../../core/tuning.js'

vi.mock('../rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))

// One view, 100 m above a field of 260 × 110 m, for an ortho of 6 blocks of 1,024².
const W = 260,
  H = 110,
  w = 300,
  h = 150
// (a plan that splits the run takes the surface's grid)
const dem = () => ({
  kind: 'dem',
  grid: {
    width: W,
    height: H,
    gsd: 1,
    originX: -W / 2,
    originY: H / 2,
    data: new Float32Array(W * H),
    mask: new Uint8Array(W * H).fill(1),
    frame: { origin: [0, 0, 0], east: [1, 0, 0], north: [0, 1, 0], up: [0, 0, 1], crs: 'local', unit: 'm' },
  },
})
const input = {
  streamed: true,
  spillFolder: null,
  surface: dem(),
  maps: [
    {
      uuid: 'a',
      width: w,
      height: h,
      K: { fx: 100, fy: 100, cx: w / 2, cy: h / 2 },
      R: [
        [1, 0, 0],
        [0, -1, 0],
        [0, 0, -1],
      ],
      t: [0, 0, 100],
      files: {
        depth: new Blob([new Float32Array(w * h).fill(100)]),
        cost: new Blob([new Float32Array(w * h)]),
        rgb: new Blob([new Uint8Array(3 * w * h).fill(90)]),
      },
    },
  ],
  images: [],
  settings: { blend: 'best', gsd: 0.1, orthoShares: 7, fillRadius: 0 },
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 50))

describe('a share of a split orthophoto', () => {
  it('lets go of its photos and its ports to the other workers when it fails', async () => {
    const ops = makeOrthoOps()
    const mine = { ...input, surface: { ...input.surface } } // (the plan takes the surface)
    const { result } = await ops.orthoPlan([mine], { emit: () => {} })
    const port = { postMessage: vi.fn(), close: vi.fn() }
    const running = ops.orthoShare([mine, result.plan, result.shares.flat(), { token: 't', links: [port] }], {
      emit: (ev) => {
        if (ev === 'photo') throw new Error('the page is gone')
      },
    })
    await expect(running).rejects.toThrow('the page is gone')
    expect(port.close).toHaveBeenCalledOnce()
  }, 60_000)

  it('lets only a few finished blocks wait for the writer, then stops until one is written', async () => {
    const ops = makeOrthoOps()
    const events = []
    const emit = (ev, args) => events.push([ev, args])
    const { result: planned } = await ops.orthoPlan([input], { emit })
    const { plan, shares } = planned
    const reserved = events.filter(([ev]) => ev === 'reserve').map(([, [r]]) => r)
    expect(reserved).toEqual([{ step: 'ortho', bytes: plan.memory.bytes - plan.memory.photoBytes }])

    // The page's side: every photo is this share's own, and no block is written yet.
    const blocks = []
    const running = ops.orthoShare([input, plan, shares.flat(), { token: 't' }], {
      emit: (ev, args) => {
        if (ev === 'block') blocks.push(args[0])
        if (ev === 'photo' && args[0] === 'ask')
          ops.orthoReply(['t', { ask: args[2], answer: { own: true, spill: false } }])
      },
    })
    const all = plan.groupBlockLists.flat().length
    expect(all).toBe(6)
    const wait = RASTER_TUNING.orthoBlocksWaiting
    let ended = false
    running.then(() => (ended = true))
    for (let written = 0; written < all; written++) {
      const sent = Math.min(all, written + wait)
      await vi.waitFor(() => expect(blocks).toHaveLength(sent), 20_000)
      await settled()
      expect(blocks).toHaveLength(sent)
      // The share is not over before its last block is written: its worker may take another.
      expect(ended).toBe(false)
      await ops.orthoReply(['t', { written: true }])
    }
    const { result } = await running
    expect(result).toMatchObject({ blocks: all, colourMaps: [0] })
    // Nobody listens for that share any more.
    expect(await ops.orthoReply(['t', { written: true }])).toEqual({ result: false })
  }, 60_000)
})

describe('where the multiband blend runs', () => {
  const mosaic = { ...input.settings, blend: 'mosaic', seamBlend: 'multiband', useGpu: true }

  it.each([
    ['on the GPU, a block at a time, where one answers', { destroy: vi.fn() }, mosaic, true],
    ['on the CPU without one', null, mosaic, false],
    ['on the CPU when the compute setting says so', { destroy: vi.fn() }, { ...mosaic, useGpu: false }, false],
  ])('%s', async (_, blend, settings, gpu) => {
    const ops = makeOrthoOps({ openBlend: async () => blend })
    const { result } = await ops.orthoPlan([{ ...input, surface: dem(), settings }], { emit: () => {} })
    expect(result.plan.memory.gpu).toBe(gpu)
    if (gpu) expect(result.plan.groupBlocks).toBe(1)
  })
})
