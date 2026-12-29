import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createProductRuns } from './productRuns.js'
import { createPool, makeScene, orthoRuns } from './orthoRun.testutil.js'
import { collectGarbage, liveBufferBytes, watchedConstructors } from '../../core/products/liveBuffers.testutil.js'
import { fakeDisk } from '../../utils/opfs/orthoSpill.testutil.js'
import { makeOrthoOps } from '../../workers/ops/ortho.js'

const at = vi.hoisted(() => ({ pool: null, disk: null }))
vi.mock('../../workers/rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))
// A compressed tile is a Blob, which a browser keeps outside the tab's process.
vi.mock('../../workers/deflateTile.js', () => ({
  deflateTile: async () => ({ length: 1, part: new Blob(['.']) }),
}))
vi.mock('../../workers/computeClient.js', async () =>
  (await import('./orthoRun.testutil.js')).poolClient(() => at.pool),
)
vi.mock('../../utils/opfs/orthoSpill.js', async () =>
  (await import('../../utils/opfs/orthoSpill.testutil.js')).diskFiles(() => at.disk),
)

const scene = makeScene()
beforeAll(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('ImageData', class {})
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } })
})
beforeEach(() => {
  vi.stubGlobal('crossOriginIsolated', true)
  at.pool = createPool()
  at.disk = fakeDisk()
})
afterAll(() => vi.unstubAllGlobals())

const MB = 2 ** 20
const graphcut = { blend: 'mosaic', seamline: 'graphcut', seamBlend: 'multiband', colourBalance: true }

describe('the memory of an orthophoto run', () => {
  // The plan against the buffers that are really in use, measured at every allocation of
  // 256 KB or more by any of the workers or the page, with those of the browser's own
  // photo decode (the decoder of the scene makes them). The finished blocks wait for a slow
  // writer.
  it.each([
    ['a mosaic on three workers', { ...graphcut, orthoWorkers: 3 }, true],
    ['a mosaic on one worker', { ...graphcut, orthoWorkers: 1 }, true],
    ['a mosaic on two workers without shared memory', { ...graphcut, orthoWorkers: 2 }, false],
    ['the average on three workers', { blend: 'average', orthoWorkers: 3 }, true],
    [
      'the average on two workers, most photos in files',
      { blend: 'average', orthoWorkers: 2, memBudgetBytes: 140 * MB },
      true,
    ],
    [
      'the best view on two workers, most photos in files',
      { blend: 'best', orthoWorkers: 2, memBudgetBytes: 180 * MB },
      true,
    ],
  ])(
    'stays within its plan: %s',
    async (_, settings, isolated) => {
      vi.stubGlobal('crossOriginIsolated', isolated)
      at.pool = createPool({ writeMs: 60 })
      const runs = orthoRuns(createProductRuns, scene)
      const onDisk = () => [...at.disk.files.values()].reduce((n, f) => n + f.byteLength, 0)
      const before = liveBufferBytes()
      let peak = 0
      const plain = {}
      const watched = watchedConstructors(() => (peak = Math.max(peak, liveBufferBytes() - before - onDisk())), 2 ** 18)
      for (const [name, T] of Object.entries(watched)) {
        plain[name] = globalThis[name]
        globalThis[name] = T
      }
      let got
      try {
        got = await runs.run({ ...settings, groupBlocks: 1, pixels: false })
      } finally {
        Object.assign(globalThis, plain)
      }
      expect(got.record, got.lines.at(-1)).not.toBeNull()
      const planned = Math.max(...at.pool.reserved)
      if (settings.memBudgetBytes || !isolated) expect(at.disk.written).toBeGreaterThan(3)
      expect(peak).toBeLessThanOrEqual(planned)
      expect(peak).toBeGreaterThan(0.3 * planned) // (it was measured)
    },
    120_000,
  )

  it('holds one copy of the surface once the workers share it', async () => {
    const ops = makeOrthoOps()
    const { width: w, height: h } = scene.dem
    const input = {
      streamed: true,
      maps: scene.maps,
      images: [],
      spillFolder: null,
      surface: {
        kind: 'dem',
        grid: { ...scene.dem, data: new Float32Array(w * h), mask: new Uint8Array(w * h).fill(1) },
      },
      settings: { blend: 'best', gsd: 0.1, orthoShares: 2, fillRadius: 0 },
    }
    const made = [new WeakRef(input.surface.grid.data), new WeakRef(input.surface.grid.mask)]
    const { result } = await ops.orthoPlan([input], { emit: () => {} })
    expect(result.plan.built.data.buffer).toBeInstanceOf(SharedArrayBuffer)
    await new Promise((resolve) => setTimeout(resolve)) // (a weak hold lasts to the end of its task)
    collectGarbage()
    expect(made.map((ref) => ref.deref())).toEqual([undefined, undefined])
  })
})
