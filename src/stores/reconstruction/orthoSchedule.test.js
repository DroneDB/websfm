import { deflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { createProductRuns } from './productRuns.js'
import { createPool, makeScene, orthoRuns, pixelDigest, randomSchedule } from './orthoRun.testutil.js'
import { CHUNK_BYTES } from '../../core/products/orthoWindow.js'
import { fakeDisk } from '../../utils/opfs/orthoSpill.testutil.js'

const at = vi.hoisted(() => ({ pool: null, disk: null }))
// Blocks of 32 cells, in tiles of 16: many groups of blocks over a small ortho.
vi.mock('../../core/products/rasterSize.js', async (original) => ({ ...(await original()), ORTHO_TILE: 16 }))
vi.mock('../../core/products/orthoBlocks.js', async (original) => ({
  ...(await original()),
  ORTHO_BLOCK_MIN: 32,
  orthoBlockSize: () => 32,
}))
vi.mock('../../workers/rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))
vi.mock('../../workers/deflateTile.js', () => ({
  deflateTile: async (bytes) => deflateSync(bytes),
}))
vi.mock('../../workers/computeClient.js', async () =>
  (await import('./orthoRun.testutil.js')).poolClient(() => at.pool),
)
vi.mock('../../utils/opfs/orthoSpill.js', async () =>
  (await import('../../utils/opfs/orthoSpill.testutil.js')).diskFiles(() => at.disk),
)

// A depth map's file, read when the schedule comes to it.
class ScheduledFile extends Blob {
  constructor(bytes, schedule) {
    super([])
    Object.assign(this, { bytes, schedule })
    Object.defineProperty(this, 'size', { value: bytes.byteLength })
  }
  slice(from, to) {
    return new ScheduledFile(this.bytes.slice(from, to), this.schedule)
  }
  async arrayBuffer() {
    await this.schedule.wait('read a map')
    return this.bytes.slice(0)
  }
}

const scene = makeScene(),
  strip = makeScene({ strip: true })
beforeAll(async () => {
  setActivePinia(createPinia())
  vi.stubGlobal('ImageData', class {})
  vi.stubGlobal('crossOriginIsolated', true)
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } })
  for (const m of [...scene.maps, ...strip.maps])
    for (const f of Object.values(m.files)) f.bytes = await f.arrayBuffer()
})
afterAll(() => vi.unstubAllGlobals())

const filesOn = (scene, schedule) =>
  scene.maps.map((m) => ({
    ...m,
    files: Object.fromEntries(Object.entries(m.files).map(([k, f]) => [k, new ScheduledFile(f.bytes, schedule)])),
  }))

// The plan gives way to the seed's: how many workers, how much memory for the photos (none, a
// few, most, all) and for the depth maps of each worker, how many photos ahead. Each photo is
// refused once by a third of the seeds, as by a browser that is short of memory.
async function runOnce(
  seed,
  settings,
  { scene: on = scene, workers = [2, 3, 4, 5, 6, 7], chunks = [0, 1, 2, 5, 2000] } = {},
) {
  const schedule = randomSchedule(seed)
  const pick = (list) => list[Math.floor(schedule.random() * list.length)]
  const orthoWorkers = pick(workers)
  const memory = {
    photoBytes: pick(chunks) * CHUNK_BYTES,
    cacheBytes: pick([1, 2e6, 1e9]),
    photoPrefetch: pick([1, 2, 4]),
  }
  const refusals = new Set(pick([true, false, false]) ? on.maps.keys() : [])
  at.disk = fakeDisk({ schedule })
  at.pool = createPool({
    writeMs: 1,
    schedule,
    replan: (plan) => Object.assign(plan.memory, memory),
    refuse: (k) => refusals.delete(k),
  })
  const runs = orthoRuns(createProductRuns, { ...on, maps: filesOn(on, schedule) })
  const { record, lines } = await schedule.run(
    () => runs.run({ gsd: 1, groupBlocks: 1, ...settings, orthoWorkers, pixels: false }),
    () => at.pool.busy(),
  )
  if (!record) throw new Error(lines.at(-1))
  return {
    digest: await pixelDigest(record.cog),
    log: lines.join('\n'),
    spilled: at.disk.written,
    limit: memory.photoBytes,
  }
}

describe('an orthophoto whose messages, decodes, reads and writes come in any order', () => {
  // Nothing in a run waits for another photo, block or worker in a circle: whoever is to
  // decode a photo waits for no other (orthoPhotos.js). A run that stops says who waits.
  it.each([
    ['the best view', 200, { blend: 'best' }],
    ['a multiband mosaic', 60, { blend: 'mosaic', seamline: 'nadir', seamBlend: 'multiband', blendLevels: 2 }],
  ])(
    'ends, with each photo decoded once and the same pixels: %s',
    async (_, seeds, settings) => {
      let first = null,
        stolen = 0,
        spilled = 0
      for (let seed = 1; seed <= seeds; seed++) {
        const got = await runOnce(seed, settings)
        first ??= got.digest
        expect([seed, got.digest]).toEqual([seed, first])
        expect(got.log).toMatch(/ 10 photo decodes for 10 photos used/)
        // The maps read for the blocks, said against the least that a run needs: each map once.
        expect(got.log).toMatch(/ (\d+) depth map reads \(at least 10 needed\): \1 for the blocks,/)
        stolen += /offered to workers that finished early/.test(got.log)
        spilled += got.spilled > 0
        // (all that was ever made for them, whatever a collection has taken back)
        expect(at.pool.photosMade()).toBeLessThanOrEqual(got.limit)
      }
      expect(Math.min(stolen, spilled)).toBeGreaterThan(seeds / 8)
    },
    240_000,
  )

  // Photos of two to five chunks along a strip: the first are done before the last are read,
  // so with little memory a photo is written into the chunks of others, whole or in part.
  it.each([
    ['the best view', { blend: 'best' }, 4],
    ['a mosaic, which takes two chunks of each', { blend: 'mosaic', seamline: 'nadir', seamWidth: 0 }, 0],
  ])(
    'writes photos into the memory of those that are done, with the same pixels: %s',
    async (_, settings, least) => {
      let first = null,
        mixed = 0 // seeds with a photo in chunks of several others
      for (let seed = 1; seed <= 16; seed++) {
        const got = await runOnce(
          seed,
          { gsd: 0.3, groupBlocks: 8, ...settings },
          { scene: strip, workers: [2, 3], chunks: [6, 9, 14, 2000] },
        )
        first ??= got.digest
        expect([seed, got.digest]).toEqual([seed, first])
        const [made, placed] = [at.pool.photosMade(), at.pool.photosPlaced]
        expect(made).toBeLessThanOrEqual(got.limit)
        expect([seed, placed > made]).toEqual([seed, true])
        mixed += at.pool.photosMixed > 0
      }
      expect(mixed).toBeGreaterThanOrEqual(least)
    },
    240_000,
  )
})
