import { describe, it, expect } from 'vitest'
import {
  DEPTH_BAND_MARKS,
  UPLOAD_DEVICE_BYTES,
  LOSS_WINDOW_MS,
  afterLoss,
  depthCallVram,
  limitAfterLoss,
  planDepthVram,
  planMatchVram,
  planTextureVram,
  planVram,
} from './vramPlan.js'

const MiB = 2 ** 20

describe('planVram', () => {
  // A way's need: `tile` MB a item, and a buffer of `tile` MB.
  const need = (tile, items) => ({ bytes: tile * items * MiB, bufferBytes: tile * MiB, bindingBytes: tile * MiB })
  it.each([
    ['everything fits', {}, [true, 400, 2, null]],
    ['the total does not: smaller tiles first', { vramBytes: 500 * MiB }, [true, 200, 2, null]],
    ['the buffer does not: a smaller tile', { bufferBytes: 250 * MiB }, [true, 200, 2, null]],
    ['the binding does not', { bindingBytes: 120 * MiB }, [true, 100, 2, null]],
    ['no tile is enough: fewer items at the smallest', { vramBytes: 150 * MiB }, [true, 100, 1, null]],
    ['nothing fits: the CPU', { vramBytes: 50 * MiB }, [false, 100, 1, 'vram']],
    ['a buffer no tile holds', { bufferBytes: 50 * MiB }, [false, 100, 1, 'buffer']],
    ['an unknown limit is none', { vramBytes: null, bufferBytes: 0 }, [true, 400, 2, null]],
  ])('%s', (_, limits, expected) => {
    const p = planVram({ tiles: [400, 200, 100], items: [2, 1], need, limits })
    expect([p.gpu, p.tile, p.items, p.over]).toEqual(expected)
    // What the default way lacks, for the notice of a changed result.
    const [[name, limitBytes] = []] = Object.entries(limits).filter(([, bytes]) => bytes)
    const over = name?.replace('Bytes', '')
    expect(p.short).toEqual(name ? { over, needBytes: over === 'vram' ? 800 * MiB : 400 * MiB, limitBytes } : null)
  })
})

describe('the steps under 128 MiB a binding and 256 MiB a buffer', () => {
  const limits = { bindingBytes: 128 * MiB, bufferBytes: 256 * MiB }
  const wide = { width: 4000, height: 3000 }
  const map = { sizes: [wide], tilePx: 4096, tileOverlap: 64, sources: 10, acmh: true, prior: true }
  it.each([
    // [case, run, the tile (0: whole maps), on the GPU]
    ['a small map runs whole', { ...map, sizes: [{ width: 1000, height: 750 }], geom: true }, 4096, true],
    ['one pass: the state (16 B a pixel) sets the tile', { ...map, geom: false }, 2048, true],
    ['the geometric pass: the sources’ depths do', { ...map, geom: true }, 1024, true],
  ])('%s', (_, run, tile, gpu) => {
    const p = planDepthVram({ ...run, limits })
    expect([p.tile, p.gpu]).toEqual([tile, gpu])
    expect(p.bindingBytes).toBeLessThanOrEqual(limits.bindingBytes)
  })

  // The layers of the sources are as wide as the widest and as high as the highest photo.
  it('counts upright photos beside wide ones, and photos of other sizes, by the layers they share', () => {
    const upright = { width: 3000, height: 4000 }
    const bytesOf = (sizes, tilePx = 0) => depthCallVram({ ...map, sizes, tilePx, geom: true }).bufferBytes
    expect(bytesOf([wide])).toBe(4 * 4000 * 3000 * 10)
    expect(bytesOf([wide, upright])).toBe(4 * 4000 * 4000 * 10)
    expect(bytesOf([{ width: 500, height: 400 }, wide])).toBe(bytesOf([wide]))
    // In tiles, a crop is the box of a turned tile, whichever way the photos stand.
    expect(bytesOf([wide, upright], 1024)).toBe(bytesOf([wide], 1024))
    const limits = { bufferBytes: 500 * MiB }
    const tileOf = (sizes) => planDepthVram({ ...map, sizes, tilePx: 0, geom: true, limits }).tile
    expect([tileOf([wide]), tileOf([wide, upright])]).toEqual([0, 2048])
  })

  // The geometric pass starts from the first pass's normals (12 B a pixel), prior or not.
  it('counts the normals that a pass starts from', () => {
    const bytesOf = (passes) =>
      (depthCallVram({ ...map, sources: 1, ...passes }).bytes - 8 * DEPTH_BAND_MARKS - UPLOAD_DEVICE_BYTES) /
      (4000 * 3000)
    expect(bytesOf({ prior: false, geom: false })).toBe(45 + 4 + 2)
    expect(bytesOf({ prior: false, geom: true })).toBe(45 + 4 + 12 + 6)
    expect(bytesOf({ prior: true, geom: true })).toBe(45 + 4 + 12 + 16 + 6)
  })

  it('leaves a run without limits as it was', () => {
    for (const tilePx of [0, 4096]) expect(planDepthVram({ ...map, geom: true, tilePx }).tile).toBe(tilePx)
  })

  const match = { keypoints: 40000, dim: 128, packed: true, cacheBytes: 1024 * MiB }
  it.each([
    ['no VRAM limit: the run’s own cache', {}, 1024 * MiB, true],
    ['the cache halves until it fits', { vramBytes: 300 * MiB }, 256 * MiB, true],
    ['not even the smallest cache', { vramBytes: 8 * MiB }, 16 * MiB, false],
    ['descriptors past a binding', { bindingBytes: MiB }, 16 * MiB, false],
  ])('matching: %s', (_, given, cache, gpu) => {
    const p = planMatchVram({ ...match, limits: given })
    expect([p.items, p.gpu]).toEqual([cache, gpu])
  })

  const mesh = { vertices: 5e6, faces: 1e7, bufferSide: 1536, copies: 8 }
  it.each([
    ['all copies where there is no limit', {}, 8, true],
    ['as many as the VRAM holds', { vramBytes: 700 * MiB }, 3, true],
    ['one more than a card holds: the CPU', { vramBytes: 100 * MiB }, 1, false],
    ['a mesh past one buffer: the CPU', { bufferBytes: 64 * MiB }, 1, false],
  ])('texture: %s', (_, given, copies, gpu) => {
    const p = planTextureVram({ ...mesh, limits: given })
    expect([p.items, p.gpu]).toEqual([copies, gpu])
  })
})

describe('limitAfterLoss', () => {
  it.each([
    ['halves the computer’s limit', { limitBytes: 8000, plannedBytes: 100 }, 4000],
    ['halves the plan where the limit is unknown', { limitBytes: null, plannedBytes: 100 }, 50],
    ['or what the computer has at least', { limitBytes: null, plannedBytes: 100, atLeastBytes: 8000 }, 4000],
    ['or the plan where that is more', { limitBytes: null, plannedBytes: 9000, atLeastBytes: 8000 }, 4500],
    ['gives none after a loss within the window', { limitBytes: 8000, lastLossAt: 1 }, null],
    ['halves again once the window is past', { limitBytes: 8000, lastLossAt: -LOSS_WINDOW_MS }, 4000],
  ])('%s', (_, state, expected) => {
    expect(limitAfterLoss({ ...state, now: 2 })).toBe(expected)
  })
})

describe('afterLoss', () => {
  it.each([
    ['goes on on a new device after a first loss', {}, [4000, 'device']],
    ['waits for a GPU after a second one soon after, to go on within half again', { lastLossAt: 1 }, [4000, 'wait']],
    ['stays on the processor after a loss of the GPU it came back to', { returned: true }, [null, 'processor']],
  ])('%s', (_, state, expected) => {
    const { vramBytes, next } = afterLoss({ limitBytes: 8000, ...state, now: 2 })
    expect([vramBytes, next]).toEqual(expected)
  })
})
