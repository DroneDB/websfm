import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keypointsFromObjects } from './keypoints.js'

// The backend of a learned detection or matching run in one worker, over the real choice
// (ort.js, the adapter request) with ONNX Runtime faked: its sessions say what they ran on.
const fake = vi.hoisted(() => ({ ran: [], hangsOnGpu: false, failsOnGpu: false, emptyOnGpu: false }))
vi.mock('onnxruntime-web/webgpu', () => ({
  env: { wasm: {}, versions: { web: '0' } },
  Tensor: class {},
  InferenceSession: {
    create: async (model, { executionProviders: [backend] }) => ({
      inputNames: ['image'],
      // One keypoint; the matcher reads the first output as one pair of indices.
      outputNames: ['keypoints', 'scores', 'descriptors'],
      run() {
        fake.ran.push(backend)
        if (fake.failsOnGpu && backend === 'webgpu') return Promise.reject(new Error('device lost'))
        if (fake.hangsOnGpu && backend === 'webgpu') return new Promise(() => {})
        return Promise.resolve({
          keypoints: { data: new Float32Array(2), dims: [1, 1, 2] },
          scores: { data: new Float32Array(1), dims: [1, 1] },
          descriptors: {
            data: new Float32Array(128).fill(fake.emptyOnGpu && backend === 'webgpu' ? 0 : 0.1),
            dims: [1, 1, 128],
          },
        })
      },
    }),
  },
}))
vi.mock('../models/modelCache.js', () => ({ modelBytes: async () => new Uint8Array(1) }))

const photo = { kps: keypointsFromObjects([{ x: 1, y: 1 }]), desc: new Float32Array(128) }
const pair = { kpsA: photo.kps, descA: photo.desc, wA: 2, hA: 2, kpsB: photo.kps, descB: photo.desc, wB: 2, hB: 2 }

// One worker, freshly started, told that the page found no adapter: it asks once, and
// again after 30 s. `gpu`: whether it finds one.
// Its binding limit gives tiles of 384 px.
const nvidia = { info: { vendor: 'nvidia' }, limits: { maxStorageBufferBindingSize: 128 * 2 ** 20 } }
async function startWorker({ gpu = false } = {}) {
  vi.resetModules()
  const browser = { adapter: gpu ? nvidia : null }
  vi.stubGlobal('name', 'compute no-gpu-adapter')
  vi.stubGlobal('navigator', { userAgent: 'Chrome/140', gpu: { requestAdapter: async () => browser.adapter } })
  const { makeKeypointOps } = await import('../../workers/ops/keypoints.js')
  const lightglue = await import('./lightglue.js')
  const warnings = []
  const onLog = (text, level) => level === 'warn' && warnings.push(text)
  const emit = (_, args) => onLog(...args)
  const raster = (side) => ({ data: new Uint8ClampedArray(side * side * 4), width: side, height: side, scale: 1 })
  const detectOn = (side, options) => {
    const { detect } = makeKeypointOps({ rasterize: async () => ({ ...raster(side), natW: side, natH: side }) })
    return (run) => detect(['photo', { detector: 'aliked', ...options, ...run }], { emit }).then((r) => r.result)
  }
  return {
    warnings,
    detect: detectOn(64),
    detectAutoTiled: detectOn(600, { tiling: 'auto' }),
    detectTiled: detectOn(256, { tiling: 'manual', tileSize: 256 - 64 }),
    match: (run) => lightglue.matchLightGlue({ ...pair, useGpu: true, onLog, ...run }),
    matchTiled: (run) => lightglue.matchLightGlueTiled({ ...pair, useGpu: true, onLog, ...run }),
    async gpuAnswers() {
      browser.adapter = nvidia
      await vi.advanceTimersByTimeAsync(30_000)
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(fake, { ran: [], hangsOnGpu: false, failsOnGpu: false, emptyOnGpu: false })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// The backends that ran since the last look.
const ranOn = () => [...new Set(fake.ran.splice(0))]

describe.each(['detect', 'detectTiled', 'match', 'matchTiled'])('the backend of a run (%s)', (op) => {
  it('stays the one it began with, and the next run takes the GPU found meanwhile', async () => {
    const worker = await startWorker()
    expect((await worker[op]({ runId: 1 })).runBackend).toBe('wasm')
    await worker.gpuAnswers()
    await worker[op]({ runId: 1 })
    expect(ranOn()).toEqual(['wasm'])
    expect((await worker[op]({ runId: 2 })).runBackend).toBe('webgpu')
    expect(ranOn()).toEqual(['webgpu'])
  })

  it('is followed by a worker that takes over and finds what the first one did not', async () => {
    const first = await startWorker()
    const { runBackend } = await first[op]({ runId: 1 })
    const second = await startWorker({ gpu: true })
    await second[op]({ runId: 1, runBackend })
    expect(ranOn()).toEqual(['wasm'])
    await second[op]({ runId: 2 })
    expect(ranOn()).toEqual(['webgpu'])
  })

  it('changes to the CPU, with one warning and nothing lost, when a worker takes over and finds no GPU', async () => {
    const first = await startWorker({ gpu: true })
    const { runBackend } = await first[op]({ runId: 1 })
    expect(ranOn()).toEqual(['webgpu'])
    const second = await startWorker()
    // Two calls sent before the first of them has answered.
    const results = [await second[op]({ runId: 1, runBackend }), await second[op]({ runId: 1, runBackend })]
    expect(results.map((r) => r.runBackend)).toEqual(['wasm', 'wasm'])
    expect(ranOn()).toEqual(['wasm'])
    expect(second.warnings).toHaveLength(1)
  })

  it.each([
    ['failed', 'failsOnGpu'],
    ['gave an empty answer without an error', 'emptyOnGpu'],
  ])('is reported as the CPU after its GPU %s', async (_, how) => {
    const worker = await startWorker({ gpu: true })
    fake[how] = true
    expect((await worker[op]({ runId: 1 })).runBackend).toBe('wasm')
    expect(fake.ran.filter((b) => b === 'webgpu')).toHaveLength(1)
  })
})

it.each(['match', 'matchTiled'])(
  'limits the first pair on the GPU in time, also after pairs on the CPU (%s)',
  async (op) => {
    const worker = await startWorker()
    await worker[op]({ runId: 1 })
    await worker.gpuAnswers()
    fake.hangsOnGpu = true
    let result = null
    void worker[op]({ runId: 2 }).then((r) => (result = r))
    await vi.waitFor(() => expect(fake.ran).toEqual(['wasm', 'webgpu']))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(result).toMatchObject({ matches: [{}], runBackend: 'wasm' })
    expect(fake.ran).toEqual(['wasm', 'webgpu', 'wasm'])
  },
)

it('sizes automatic tiles by the backend of the run, not by an earlier miss', async () => {
  const worker = await startWorker()
  expect((await worker.detectAutoTiled({ runId: 1 })).diag.tiles).toBeUndefined() // in one pass
  await worker.gpuAnswers()
  expect((await worker.detectAutoTiled({ runId: 1 })).diag.tiles).toBeUndefined()
  expect((await worker.detectAutoTiled({ runId: 2 })).diag).toMatchObject({ tiles: 4, tileSize: 384 })
})
