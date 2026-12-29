import { setImmediate } from 'node:timers'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { fromArrayBuffer } from 'geotiff'
import { createProductRuns } from './productRuns.js'
import { createPool, makeScene, orthoRuns } from './orthoRun.testutil.js'
import { fakeDisk } from '../../utils/opfs/orthoSpill.testutil.js'
import { RASTER_TUNING } from '../../core/tuning.js'

const at = vi.hoisted(() => ({ pool: null, disk: null, longestRun: Infinity }))
vi.mock('../../workers/rasterPreview.js', () => ({ rasterToPng: async () => new Blob(['png']) }))
// Labels as noisy as `longestRun` cells: the same labels, in runs of at most that many.
vi.mock('../../core/products/orthoCrops.js', async (original) => {
  const crops = await original()
  const short = (v) => {
    const parts = []
    for (let n = (v & 0xffff) + 1; n > 0; n -= at.longestRun)
      parts.push((v & 0xffff0000) | (Math.min(n, at.longestRun) - 1))
    return parts
  }
  const encodeRuns = (plane) => Uint32Array.from([...crops.encodeRuns(plane)].flatMap(short))
  return { ...crops, encodeRuns }
})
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
  at.longestRun = Infinity
})
afterAll(() => vi.unstubAllGlobals())

describe('an orthophoto over the pool, behind a real lens', () => {
  // The digests are of the same run by the code before each photo was decoded once: this
  // scene and this pool, over workers that decoded a photo again for every pass and block
  // that wanted it, with 7 workers in the pool (3 gave the same). Its maps were the ones
  // their files give back (depth and cost are stored compactly, depthMapCodec.js). Those with
  // colour balance are newer: one value a scene since the exposure level (exposureLevel.js).
  it.each([
    ['best, in a projected CRS', { blend: 'best' }, curved, 'f233fa410130e354', [1, 3, 7]],
    ['a graph cut, multiband and colour balance, in a projected CRS', graphcut, curved, '4c9def214b4407b5', [1, 3, 7]],
    ['average, in a projected CRS', { blend: 'average' }, curved, '34d407886ee897ea', [3]],
    [
      'feathered seams',
      { blend: 'mosaic', seamline: 'nadir', seamBlend: 'feather', seamWidth: 1 },
      flat,
      '147d353670e9f7b1',
      [7],
    ],
    ['a graph cut, multiband and colour balance', graphcut, flat, 'a2cae1f290c2db97', [7]],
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

  // The same digests with the workers' per-cell work in WebAssembly: split into labels and
  // colour, in groups, with photos in several chunks and each worker's memory used again. The
  // flat scene: in the curved one above every block has a tile that takes the exact frame,
  // which the JavaScript computes (tile affines in the kernels: the strip below).
  it.each([
    ['a graph cut, multiband and colour balance', graphcut, 'a2cae1f290c2db97', 3],
    ['the same on one worker', graphcut, 'a2cae1f290c2db97', 1],
    ['in groups of two blocks', { ...graphcut, groupBlocks: 2 }, 'a2cae1f290c2db97', 3],
    [
      'feathered seams',
      { blend: 'mosaic', seamline: 'nadir', seamBlend: 'feather', seamWidth: 1 },
      '147d353670e9f7b1',
      7,
    ],
  ])(
    'gives the same bits in the WebAssembly kernels: %s',
    async (_, settings, digest, orthoWorkers) => {
      at.pool = createPool({ kernel: true })
      const got = await run({ ...settings, orthoWorkers }, flat)
      // (nothing handed back to JavaScript, which the run would say)
      expect(got.lines.filter((l) => /^(warn|error)|in JavaScript/.test(l))).toEqual([])
      expect(got.digest).toBe(digest)
      expect(at.pool.kernelPasses).toBeGreaterThan(0)
    },
    120_000,
  )

  it('is the same without shared memory: the photos go through files, and each worker gets the labels of its groups', async () => {
    vi.stubGlobal('crossOriginIsolated', false)
    const got = await run({ ...graphcut, orthoWorkers: 3 }, flat)
    expect(got.digest).toBe('a2cae1f290c2db97')
    // The stored file: the horizontal predictor on every level (the digest is of its pixels).
    const tiff = await fromArrayBuffer(await got.record.cog.arrayBuffer())
    for (let i = 0, levels = await tiff.getImageCount(); i < levels; i++)
      expect(await (await tiff.getImage(i)).getFileDirectory().loadValue('Predictor')).toBe(2)
    once()
    expect(at.disk.files.size).toBe(0) // (removed at the end)
    expect(at.disk.written).toBe(10)
    expect(at.pool.labelled.reduce((a, b) => a + b, 0)).toBe(6) // each block's labels once
  }, 60_000)

  it.each([
    ['three workers', 3],
    ['one worker', 1],
  ])(
    'lets go of its photos: none reaches the page, whose memory waits for a collection, and the workers end: %s',
    async (_, orthoWorkers) => {
      const got = await run({ ...graphcut, orthoWorkers }, flat)
      expect(got.digest).toBe('a2cae1f290c2db97')
      expect(at.pool.photosAtPage).toBe(0)
      expect(at.pool.ended).toEqual(['']) // once, with no job under way
    },
    60_000,
  )

  it('has at most two blocks a worker waiting for a slow writer, also when it takes over groups', async () => {
    // The first photo, for the first worker's first group, takes long: the other worker is done
    // with its groups meanwhile and takes some of the first one's.
    at.pool = createPool({ writeMs: 1200, decodeMs: (k) => (k ? 0 : 3500) })
    const got = await run({ blend: 'best', orthoWorkers: 2, groupBlocks: 1 })
    expect(got.digest).toBe('f233fa410130e354')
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
    expect(got.digest).toBe('f233fa410130e354')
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

describe('an orthophoto whose workers lose each other', () => {
  // `broken(op, args)`: what the call of `op` comes to instead, or null.
  const breaks = (broken) => {
    const { call } = at.pool
    at.pool.call = (k, op, args, ...rest) => broken(op, args) ?? call(k, op, args, ...rest)
  }
  const split = { blend: 'best', orthoWorkers: 2, groupBlocks: 1 }

  it.each([
    ['an answer about a photo', (op, [, r]) => op === 'orthoReply' && r.ask != null],
    ['the word that a block is written', (op, [, r]) => op === 'orthoReply' && r.written],
    ['a block for the file', (op) => op === 'orthoCogAdd'],
  ])(
    'ends at once with the message when %s cannot be sent',
    async (_, which) => {
      breaks((op, args) => (which(op, args) ? Promise.reject(new Error('it could not be posted')) : null))
      const got = await run(split)
      expect(got.record).toBeNull()
      expect(got.lines.at(-1)).toMatch(/^error: .*it could not be posted/)
      // (its workers still wait: nothing had to end first)
      expect(at.pool.ended[0]).toMatch(/orthoShare on worker/)
    },
    60_000,
  )

  it('goes on when an answer finds its worker ended by a Cancel', async () => {
    let first = true
    const abort = Object.assign(new Error('cancelled'), { name: 'AbortError' })
    const { call } = at.pool
    at.pool.call = (k, op, args, ...rest) => {
      const sent = call(k, op, args, ...rest)
      if (op !== 'orthoReply' || !first) return sent
      first = false
      return sent.then(() => Promise.reject(abort))
    }
    expect((await run(split)).digest).toBe('f233fa410130e354')
  }, 60_000)
})

describe('an orthophoto in which nothing moves', () => {
  // The clock of the watch alone: it stands until a test moves it.
  beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] }))
  afterEach(() => vi.useRealTimers())
  const said = /nothing has moved/
  const split = { blend: 'best', orthoWorkers: 2, groupBlocks: 1 }

  it('says who decodes and who waits for whom, and ends as ever when it moves again', async () => {
    let open
    const held = new Promise((resolve) => (open = resolve))
    at.pool = createPool({
      schedule: { post: (_, fn) => setImmediate(fn), wait: (what) => (what === 'decode' ? held : Promise.resolve()) },
    })
    const runs = orthoRuns(createProductRuns, curved)
    const running = runs.run({ ...split, orthoWorkers: 3 })
    // Ten seconds at a time, what the workers still have to say in between.
    for (let i = 0; i < 20 && !runs.lines.some((l) => said.test(l)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      vi.advanceTimersByTime(10_000)
    }
    open()
    const { digest, lines } = await running
    expect(digest).toBe('f233fa410130e354')
    const told = lines.filter((l) => said.test(l))
    expect(told).toHaveLength(1)
    expect(told[0]).toMatch(/^warn: .*; the longest operation still running is worker \d decoding photo \d+ \(\d+ s\)/)
    expect(told[0]).toMatch(/worker \d: [^;]*waiting for the page about photo \d+, which worker \d has \(\d+ s\)/)
    expect(told[0]).toMatch(/blocks: 0 of 6 finished, 0 written$/)
    expect(vi.getTimerCount()).toBe(0)
  }, 60_000)

  it('takes a log line for a sign of life, also of a run on one worker', async () => {
    let say, end
    at.pool.call = (k, op, _args, onEvent) => {
      if (op === 'orthoOpenWork') return Promise.resolve([{ kind: 'writeBlock', block: 0, ms: 0 }])
      say = () => onEvent('log', ['Orthophoto: 1 of 6 blocks done', 'info', 'Products'])
      return new Promise((_, reject) => (end = reject))
    }
    const runs = orthoRuns(createProductRuns, curved)
    const running = runs.run({ ...split, orthoWorkers: 1 })
    await vi.waitFor(() => expect(say).toBeDefined())
    const wait = async (seconds) => {
      for (let t = 0; t < seconds; t += 10) {
        vi.advanceTimersByTime(10_000)
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    for (let i = 0; i < 6; i++) {
      await wait(50)
      say()
    }
    expect(runs.lines.filter((l) => said.test(l))).toEqual([])
    await wait(70)
    expect(runs.lines.filter((l) => said.test(l))).toHaveLength(1)
    end(new Error('over'))
    await running
  })

  it.each([
    ['an error', () => new Error('no such file'), /^error: .*no such file/],
    ['a cancel', () => Object.assign(new Error('cancelled'), { name: 'AbortError' }), /^info: .*cancelled/],
  ])(
    'is no longer watched after %s, and its idle workers end',
    async (_, why, line) => {
      const { call } = at.pool
      let watched = 0
      at.pool.call = (k, op, ...rest) => {
        if (op !== 'orthoShare') return call(k, op, ...rest)
        watched = vi.getTimerCount()
        return Promise.reject(why())
      }
      const got = await run(split)
      expect(got.lines.at(-1)).toMatch(line)
      expect([watched, vi.getTimerCount()]).toEqual([1, 0])
      expect(at.pool.ended).toHaveLength(1)
    },
    60_000,
  )
})

describe('an orthophoto whose labels take far more than planned', () => {
  // A run of labels for every cell: 14 MB where 1.2 MB was planned.
  beforeEach(() => (at.longestRun = 1))
  const flatDigest = 'a2cae1f290c2db97'
  const mosaic = (orthoWorkers, megabytes) =>
    run({ ...graphcut, orthoWorkers, memBudgetBytes: megabytes * 2 ** 20 }, flat)

  it.each([
    ['one worker', 1, 250],
    ['three workers', 3, 640],
  ])(
    'stays within the budget with less for the photos and maps, and the same result: %s',
    async (_, workers, megabytes) => {
      const got = await mosaic(workers, megabytes)
      expect(got.digest).toBe(flatDigest)
      expect(got.lines.join('\n')).toMatch(/the labels take 1\d MB, 1\.\d MB was planned: /)
      expect(Math.max(...at.pool.reserved)).toBeLessThanOrEqual(megabytes * 2 ** 20)
      once()
    },
    60_000,
  )

  it('goes on with fewer workers when nothing else is left to give', async () => {
    // (the plan of three workers at their least, as if the budget had ended there)
    at.pool = createPool({
      replan: ({ memory }) => {
        Object.assign(memory, { photoBytes: 0, cacheBytes: memory.least, bytes: memory.asked.budget, labelBytes: 0 })
        memory.asked.budget = 480 * 2 ** 20
      },
    })
    const got = await mosaic(3, 900)
    expect(got.digest).toBe(flatDigest)
    expect(new Set(at.pool.shares).size).toBe(2)
    expect(got.lines.join('\n')).toMatch(/workers 3 → 2/)
  }, 60_000)

  it.each([
    ['one worker', 1, 215],
    ['a split run', 2, 224],
  ])(
    'stops when no plan with the same result fits, and says so: %s',
    async (_, workers, megabytes) => {
      const got = await mosaic(workers, megabytes)
      expect(got.record).toBeNull()
      expect(got.lines.at(-1)).toMatch(/^error: .*Orthophoto stopped: it needs about \d+ MB .* is available/)
      expect(at.pool.decodes).toEqual([])
    },
    60_000,
  )
})

describe('an orthophoto whose labels take more than the plan guessed', () => {
  // A strip narrow enough to be cheap and long enough for seven blocks of 2,048 cells; the
  // tight budget plans blocks of 1,024, and labels in runs of one cell make it plan again.
  it('is the same as with memory to spare, in a frame with no exact affine', async () => {
    const long = makeScene({ strip: true, width: 12 })
    const on = async (memBudgetBytes, longestRun) => {
      at.pool = createPool({ kernel: true })
      at.longestRun = longestRun
      const settings = { ...graphcut, orthoWorkers: 2, gsd: 0.04, memBudgetBytes }
      return orthoRuns(createProductRuns, long).run(settings)
    }
    const spare = await on(8 * 2 ** 30, Infinity)
    const tight = await on(300 * 2 ** 20, 1)
    expect(spare.lines.join('\n')).toMatch(/blocks of 2048²/)
    expect(tight.lines.join('\n')).toMatch(/blocks of 1024²/)
    expect(tight.lines.join('\n')).toMatch(/the labels take .* was planned/)
    expect([...spare.lines, ...tight.lines].filter((l) => /in JavaScript/.test(l))).toEqual([])
    expect(tight.digest).toBe(spare.digest)
  }, 600_000)
})
