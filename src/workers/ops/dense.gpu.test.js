import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import initRecon from '../../wasm/reconstruction/reconstruction.js'

// The depth run's loop on a stand-in for the GPU, which computes with the WASM kernel and
// does what the test says: `gpu.fail(together)` at the start of a call, `together` the
// calls under way with it. A call under way while `gpu.losses` moves fails as on a lost
// device. Helpers run the jobs here, each prior after the next map has
// had the time of one turn of the event loop to reach its kernel call. Nothing in the run
// waits for a timer, so the calls come in the same order on a busy computer.
// A request made `again` (a run that waits for the GPU) is answered as `gpu.gives(n)` says of
// the n-th.
// `gone`: the browser gives no device any more.
const gpu = { running: 0, losses: 0, seen: [], fail: null, retried: null, asks: 0, gives: () => false, gone: false }
const turn = () => new Promise((resolve) => setImmediate(resolve))
const device = () => ({ device: { limits: { maxTextureDimension2D: 8192 } }, info: {} })
vi.mock('../gpu/device.js', () => ({
  isGpuAvailable: () => true,
  ensureDevice: async ({ again } = {}) =>
    again ? ((await gpu.gives(++gpu.asks)) ? device() : null) : gpu.gone ? null : device(),
}))
vi.mock('../gpu/depthMapGpu.js', async () => {
  const { computeDepthMap } = await import('../../core/sfm/reconstruction.js')
  return {
    prepareDepthMapGPU: async () => ({ waitMs: 0 }),
    keepSourcePlanes: () => {},
    watchRetries: (listener) => (gpu.retried = listener),
    computeDepthMapGPU: async (...args) => {
      const together = ++gpu.running
      const losses = gpu.losses
      // As depthMapGpu.js: it asks for the device first, and with none the error names no loss.
      if (gpu.gone) {
        await turn()
        throw Object.assign(new Error('the device could not be acquired again'), { deviceLost: true })
      }
      gpu.seen.push(together)
      try {
        gpu.fail?.(together)
        await turn()
        if (gpu.losses !== losses)
          throw Object.assign(new Error('device lost'), { deviceLost: true, loss: gpu.lossInfo })
        return await computeDepthMap(...args)
      } finally {
        gpu.running--
      }
    },
  }
})
vi.mock('./depthHelpers.js', async () => {
  const { prepareRaster } = await import('./depthRasters.js')
  const { finishDepthMapJob } = await import('./depthMapFinish.js')
  const { packedPlanarPrior } = await import('../../core/dense/planarPrior.js')
  return {
    createDepthHelpers: async ({ rasterize }) => ({
      count: 3,
      prepare: (job) => prepareRaster(rasterize, job),
      prior: async (...args) => (await turn(), packedPlanarPrior(...args)),
      // Without the pauses the page's finishing gives the matching: a helper's work holds
      // nothing up, and a pause is a timer, which a slow map lets in before the next call.
      finish: (job) => () => finishDepthMapJob(job, async () => {}),
      close() {},
    }),
  }
})

const { makeDenseOps } = await import('./dense.js')
const { packSparseForDense } = await import('../../core/dense/sparseInput.js')
const { SparsePoints } = await import('../../core/sfm/sparsePoints.js')

// The preview PNG needs a canvas, which Node lacks: a stand-in that encodes nothing.
beforeAll(async () => {
  // The helpers and the second map in flight follow the cores: not those of this computer.
  vi.stubGlobal('navigator', { hardwareConcurrency: 8 })
  const wasm = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
  await initRecon({ module_or_path: await readFile(fileURLToPath(wasm)) })
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(w, h) {
        this.data = new Uint8ClampedArray(4 * w * h)
      }
    },
  )
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext() {
        return { putImageData() {} }
      }
      convertToBlob() {
        return Promise.resolve(new Blob([]))
      }
    },
  )
})
afterAll(() => vi.unstubAllGlobals())

const W = 32,
  H = 24,
  K = { fx: 30, fy: 30, cx: W / 2, cy: H / 2 }
const R = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
]
const images = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
  uuid: `u${i}`,
  name: `${i}.jpg`,
  url: `${i}`,
  mask: null,
  R,
  t: [-0.4 * i, 0, 0],
  K,
  width: W,
  height: H,
}))
const rasterize = async () => ({
  data: new Uint8ClampedArray(4 * W * H).map((_, i) => (i * 37) % 251),
  width: W,
  height: H,
  scale: 1,
  scaleXY: [1, 1],
})
const sparse = () =>
  packSparseForDense(
    SparsePoints.fromRecords(
      Array.from({ length: 80 }, (_, k) => ({
        x: -1 + 0.4 * (k % 10),
        y: -1.2 + 0.3 * Math.floor(k / 10),
        z: 5,
        views: new Map(images.map((im) => [im.uuid, k])),
      })),
    ),
  )

async function run(fail, extra = {}, input = {}) {
  Object.assign(gpu, { running: 0, losses: 0, seen: [], fail, asks: 0, gone: false })
  const log = [],
    fallbacks = [],
    made = []
  const settings = {
    maxDim: W,
    maxSources: 2,
    iterations: 1,
    useGpu: true,
    gpu: { vramBytes: 1024 ** 3, lastLossAt: null },
    planarPrior: true,
    viewSelection: 'bestk',
    cpuDepthThreads: false,
    memBudgetBytes: 1024 ** 3,
    ...extra,
  }
  const events = []
  const args = [{ images, sparse: sparse(), settings, ...input }]
  const { result } = await makeDenseOps({ rasterize }).computeDepthMaps(args, {
    emit: (ev, [a]) => {
      if (ev === 'log' || ev === 'fallback') log.push(a)
      if (ev === 'fallback') fallbacks.push(a)
      if (ev === 'map') made.push(a.gpu)
      if (['leftGpu', 'cpuRate', 'gpuBack', 'gpuLoss'].includes(ev)) events.push([ev, a])
    },
  })
  return { log, fallbacks, events, made, summary: result.summary, rest: result.rest }
}

// Run `what` at the first call that starts while another is under way.
function atFirstPair(what) {
  const hit = { at: null }
  const fail = (together) => {
    if (together < 2 || hit.at != null) return
    hit.at = gpu.seen.length
    what()
  }
  return { hit, fail }
}
// The most calls at once in the last maps of the run, started well after the first pair.
const atTheEnd = () => Math.max(...gpu.seen.slice(-3))

describe('computeDepthMaps with two maps in flight', () => {
  it('matches two maps at once while nothing fails', async () => {
    const { summary } = await run(null)
    expect(atTheEnd()).toBe(2)
    expect([summary.nMaps, summary.gpuFallbacks]).toEqual([7, 0])
  })

  it('goes on one map at a time after a call that was made again, saying so once', async () => {
    const { hit, fail } = atFirstPair(() => gpu.retried(new Error('out of memory')))
    const { summary, fallbacks } = await run(fail)
    expect(hit.at).not.toBeNull()
    expect(atTheEnd()).toBe(1)
    // As a line that a problem report lists.
    expect(fallbacks.filter((l) => l.includes('one map at a time'))).toHaveLength(1)
    expect([summary.nMaps, summary.gpuFallbacks]).toEqual([7, 0])
  })

  it('computes a map that fails beside another on the CPU and goes on one at a time', async () => {
    const { fail } = atFirstPair(() => {
      throw new Error('device hiccup')
    })
    const { summary, log } = await run(fail)
    expect(atTheEnd()).toBe(1)
    expect([summary.nMaps, summary.gpuFallbacks, summary.backend]).toEqual([7, 1, 'gpu→wasm'])
    expect(log.some((l) => l.includes('the next tries the GPU again'))).toBe(true)
  })

  it('computes both maps under way again on the GPU after one lost device, one map at a time', async () => {
    const { fail } = atFirstPair(() => (gpu.losses++, (gpu.lossInfo = { reason: 'unknown' })))
    const { summary, log } = await run(fail)
    expect(log.filter((l) => l.includes('the GPU device was lost'))).toHaveLength(1)
    expect([summary.nMaps, summary.gpuFallbacks, summary.backend]).toEqual([7, 0, 'gpu'])
    expect(atTheEnd()).toBe(1)
  })

  it('leaves a GPU that fails for good once, with the cause, and times the first map on the CPU', async () => {
    let calls = 0
    const { events, made, summary } = await run(
      () => {
        if (++calls > 6) throw new Error('gone')
      },
      { streamMaps: true },
    )
    // Each map says which processor made it.
    expect(made.filter(Boolean)).toHaveLength(summary.gpuMaps)
    expect(made).toHaveLength(7)
    expect(events.map(([ev]) => ev)).toEqual(['leftGpu', 'cpuRate'])
    expect(events[0][1]).toBe('gpu-errors')
    expect(events[1][1]).toBeGreaterThan(0)
    expect(summary.nMaps).toBe(7)
    expect(summary.gpuMaps).toBeGreaterThan(0)
    expect(summary.gpuMaps).toBeLessThan(5)
  })
})

describe('computeDepthMaps of a run that waits for the GPU it lost', () => {
  const back = ['gpuBack', { maxTextureDim: null }]

  it('asks for it before each map, and ends there once it has it, naming the maps it left', async () => {
    gpu.gives = (n) => n === 3
    const { events, made, rest } = await run(null, { useGpu: false, streamMaps: true }, { awaitGpu: true })
    expect([gpu.asks, made.length, rest.length]).toEqual([3, 2, 5])
    expect(events).toContainEqual(back)
  })

  it('halves the limit twice, not more, where the browser gives no device after a first loss', async () => {
    gpu.gives = () => false
    const { fail } = atFirstPair(() => {
      gpu.losses++
      gpu.lossInfo = { reason: 'unknown' }
      gpu.gone = true
    })
    const settings = { streamMaps: true, gpu: { vramBytes: 1024 ** 3, lastLossAt: null } }
    const { events, made } = await run(fail, settings)
    expect(events.filter(([ev]) => ev === 'gpuLoss').map(([, loss]) => loss.vramBytes)).toEqual([2 ** 29, 2 ** 28])
    expect(events.filter(([ev]) => ev === 'leftGpu')).toEqual([['leftGpu', 'device-lost']])
    expect(made).toHaveLength(7)
  })

  it('goes on with its maps where the request is never answered', async () => {
    gpu.gives = () => new Promise(() => {})
    const { made, rest } = await run(null, { useGpu: false, streamMaps: true }, { awaitGpu: true })
    expect([gpu.asks, made.length, rest]).toEqual([1, 7, undefined])
  })

  it('goes on on the CPU at a second loss soon after, and asks from then on', async () => {
    gpu.gives = (n) => n === 2
    const { fail } = atFirstPair(() => (gpu.losses++, (gpu.lossInfo = { reason: 'unknown' })))
    const settings = { streamMaps: true, gpu: { vramBytes: 1024 ** 3, lastLossAt: Date.now() } }
    const { events, made, rest } = await run(fail, settings)
    expect(events.filter(([ev]) => ev === 'leftGpu' || ev === 'gpuBack')).toEqual([['leftGpu', 'device-lost'], back])
    expect(made).toContain(false)
    expect(made.length + rest.length).toBe(7)
  })
})
