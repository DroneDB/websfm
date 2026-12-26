import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keypointsFromObjects } from './keypoints.js'

// The backend of a learned detection or matching run in one worker, over the real choice
// (ort.js, the adapter request) with ONNX Runtime faked: its sessions say what they ran on.
const fake = vi.hoisted(() => ({ ran: [], hangsOnGpu: false }))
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
        if (fake.hangsOnGpu && backend === 'webgpu') return new Promise(() => {})
        return Promise.resolve({
          keypoints: { data: new Float32Array(2), dims: [1, 1, 2] },
          scores: { data: new Float32Array(1), dims: [1, 1] },
          descriptors: { data: new Float32Array(128), dims: [1, 1, 128] },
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
const nvidia = { info: { vendor: 'nvidia' } }
async function startWorker({ gpu = false } = {}) {
  vi.resetModules()
  const browser = { adapter: gpu ? nvidia : null }
  vi.stubGlobal('name', 'compute no-gpu-adapter')
  vi.stubGlobal('navigator', { userAgent: 'Chrome/140', gpu: { requestAdapter: async () => browser.adapter } })
  const { makeKeypointOps } = await import('../../workers/ops/keypoints.js')
  const lightglue = await import('./lightglue.js')
  const raster = (side) => ({ data: new Uint8ClampedArray(side * side * 4), width: side, height: side, scale: 1 })
  const detectOn = (side, options) => {
    const { detect } = makeKeypointOps({ rasterize: async () => ({ ...raster(side), natW: side, natH: side }) })
    return (run) => detect(['photo', { detector: 'aliked', ...options, ...run }]).then((r) => r.result)
  }
  return {
    detect: detectOn(64),
    detectTiled: detectOn(256, { tiling: 'manual', tileSize: 256 - 64 }),
    match: (run) => lightglue.matchLightGlue({ ...pair, useGpu: true, ...run }),
    matchTiled: (run) => lightglue.matchLightGlueTiled({ ...pair, useGpu: true, ...run }),
    async gpuAnswers() {
      browser.adapter = nvidia
      await vi.advanceTimersByTimeAsync(30_000)
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(fake, { ran: [], hangsOnGpu: false })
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

  it('is not left for the CPU by a worker that takes over and finds no GPU', async () => {
    const first = await startWorker({ gpu: true })
    const { runBackend } = await first[op]({ runId: 1 })
    const second = await startWorker()
    await expect(second[op]({ runId: 1, runBackend })).rejects.toThrow(/run the step again/)
    await second.gpuAnswers()
    await second[op]({ runId: 1, runBackend })
    expect(ranOn()).toEqual(['webgpu'])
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
