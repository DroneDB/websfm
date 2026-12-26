import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createProductRuns } from './productRuns.js'
import { createPool, makeScene, orthoRuns } from './orthoRun.testutil.js'
import { fakeDisk } from '../../utils/opfs/orthoSpill.testutil.js'
import { RASTER_TUNING } from '../../core/tuning.js'

const at = vi.hoisted(() => ({ pool: null, disk: null }))
vi.mock('../../workers/rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))
vi.mock('../../workers/computeClient.js', async () =>
  (await import('./orthoRun.testutil.js')).poolClient(() => at.pool),
)
vi.mock('../../utils/opfs/orthoSpill.js', async () =>
  (await import('../../utils/opfs/orthoSpill.testutil.js')).diskFiles(() => at.disk),
)

const curved = makeScene(),
  flat = makeScene({ curved: false })
const run = (settings, scene = curved) => orthoRuns(createProductRuns, scene).run(settings)
const graphcut = { blend: 'mosaic', seamline: 'graphcut', seamBlend: 'multiband', colourBalance: true }
const once = (pool = at.pool) => expect([...pool.decodes].sort((a, b) => a - b)).toEqual(curved.maps.map((_, i) => i))

beforeAll(() => {
  setActivePinia(createPinia())
  vi.stubGlobal('ImageData', class {})
})
beforeEach(() => {
  vi.stubGlobal('crossOriginIsolated', true)
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } })
  at.pool = createPool()
  at.disk = fakeDisk()
})
afterAll(() => vi.unstubAllGlobals())

describe('an orthophoto over the pool, behind a real lens', () => {
  // The digests are of the same run by the code before each photo was decoded once: this
  // scene and this pool, over workers that decoded a photo again for every pass and block
  // that wanted it, with 7 workers in the pool (3 gave the same).
  it.each([
    ['best, in a projected CRS', { blend: 'best' }, curved, 'd7d48d32221890f3', [1, 3, 7]],
    ['a graph cut, multiband and colour balance, in a projected CRS', graphcut, curved, '5702aff9864eae90', [1, 3, 7]],
    ['average, in a projected CRS', { blend: 'average' }, curved, 'af8b4790166c4920', [3]],
    [
      'feathered seams',
      { blend: 'mosaic', seamline: 'nadir', seamBlend: 'feather', seamWidth: 1 },
      flat,
      '147d353670e9f7b1',
      [7],
    ],
    ['a graph cut, multiband and colour balance', graphcut, flat, '337fe6ab3d934119', [7]],
  ])(
    'is the same with any number of workers: %s',
    async (_, settings, scene, digest, counts) => {
      for (const orthoWorkers of counts) {
        at.pool = createPool()
        const got = await run({ ...settings, orthoWorkers }, scene)
        expect(got.lines.filter((l) => /^(warn|error)/.test(l))).toEqual([])
        expect([orthoWorkers, got.digest]).toEqual([orthoWorkers, digest])
        once()
      }
    },
    120_000,
  )

  it('is the same without shared memory: the photos go through files, and each worker gets the labels of its groups', async () => {
    vi.stubGlobal('crossOriginIsolated', false)
    const got = await run({ ...graphcut, orthoWorkers: 3 }, flat)
    expect(got.digest).toBe('337fe6ab3d934119')
    once()
    expect(at.disk.files.size).toBe(0) // (removed at the end)
    expect(at.disk.written).toBe(10)
    expect(at.pool.labelled.reduce((a, b) => a + b, 0)).toBe(6) // each block's labels once
  }, 60_000)

  it('has at most two blocks a worker waiting for a slow writer, also when it takes over groups', async () => {
    // The first photo, for the first worker's first group, takes long: the other worker is done
    // with its groups meanwhile and takes some of the first one's.
    at.pool = createPool({ writeMs: 1200, decodeMs: (k) => (k ? 0 : 3500) })
    const got = await run({ blend: 'best', orthoWorkers: 2, groupBlocks: 1 })
    expect(got.digest).toBe('d7d48d32221890f3')
    expect(got.lines.join('\n')).toMatch(/offered to workers that finished early/)
    expect(at.pool.shares.length).toBeGreaterThan(2)
    expect(Math.max(...at.pool.waiting.values())).toBe(RASTER_TUNING.orthoBlocksWaiting)
  }, 60_000)
})

describe('an orthophoto whose photos do not fit in memory', () => {
  // Room for two workers and less than half of the photos.
  const tight = { blend: 'best', orthoWorkers: 2, memBudgetBytes: 180 * 2 ** 20 }

  it('keeps the rest in temporary files, with the same result', async () => {
    const got = await run(tight)
    expect(got.digest).toBe('d7d48d32221890f3')
    once()
    expect(new Set(at.pool.shares).size).toBe(2)
    expect(at.disk.written).toBeGreaterThan(3)
  }, 60_000)

  it('does not start when the browser has no storage for them, and says what they need', async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 5 * 2 ** 20, usage: 2 ** 20 }) } })
    const got = await run(tight)
    expect(got.record).toBeNull()
    expect(got.lines.at(-1)).toMatch(/^error: .*need about [\d.]+ MB of browser storage.*4\.0 MB of it is free/)
    expect(at.pool.decodes).toEqual([])
    // On one worker too.
    const alone = await run({ ...tight, orthoWorkers: 1, memBudgetBytes: 110 * 2 ** 20 })
    expect(alone.lines.at(-1)).toMatch(/^error: .*need about [\d.]+ MB of browser storage.*4\.0 MB of it is free/)
  }, 60_000)

  it.each([
    ['is full from the start', 0],
    ['fills up during the run', 5e6],
  ])(
    'stops when the disk %s, with two workers at work, and says what the files need',
    async (_, free) => {
      at.disk = fakeDisk({ free })
      const got = await run(tight)
      expect(new Set(at.pool.shares).size).toBe(2)
      expect(got.record).toBeNull()
      expect(got.lines.at(-1)).toMatch(/^error: .*need about [\d.]+ MB of browser storage.*QuotaExceededError/)
    },
    60_000,
  )
})
