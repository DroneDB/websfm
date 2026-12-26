import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LEARNED_DETECTORS } from './learnedDetectors.js'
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
const image = new Float32Array(12)

let adapter, detect, match, matchTiled
beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  Object.assign(fake, { ran: [], hangsOnGpu: false })
  adapter = null
  // A worker told that the page found no adapter: it asks once, and again after 30 s.
  vi.stubGlobal('name', 'compute no-gpu-adapter')
  vi.stubGlobal('navigator', { userAgent: 'Chrome/140', gpu: { requestAdapter: async () => adapter } })
  const { detectLearned } = await import('./learnedDetect.js')
  const lightglue = await import('./lightglue.js')
  detect = (runId) => detectLearned(LEARNED_DETECTORS.aliked, image, 2, 2, { runId })
  match = (runId) => lightglue.matchLightGlue({ ...pair, useGpu: true, runId })
  matchTiled = (runId) => lightglue.matchLightGlueTiled({ ...pair, useGpu: true, runId })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function gpuAnswers() {
  adapter = { info: { vendor: 'nvidia' } }
  await vi.advanceTimersByTimeAsync(30_000)
}

describe('the backend of a run', () => {
  it.each([
    ['a detection', () => detect],
    ['a matching', () => match],
    ['a tiled matching', () => matchTiled],
  ])('stays the one %s began with, and the next run takes the GPU found meanwhile', async (_, op) => {
    const run = op()
    await run() // names no run: these count as one
    await gpuAnswers()
    await run()
    await run('next')
    await run('next')
    expect(fake.ran).toEqual(['wasm', 'wasm', 'webgpu', 'webgpu'])
  })

  it.each([
    ['', () => match],
    ['tiled ', () => matchTiled],
  ])('limits the first %spair on the GPU in time, also after pairs on the CPU', async (_, op) => {
    await op()('first')
    await gpuAnswers()
    fake.hangsOnGpu = true
    let matches = null
    void op()('second').then((r) => (matches = r.matches))
    await vi.waitFor(() => expect(fake.ran).toEqual(['wasm', 'webgpu']))
    await vi.advanceTimersByTimeAsync(30_000)
    expect(matches).toHaveLength(1)
    expect(fake.ran).toEqual(['wasm', 'webgpu', 'wasm'])
  })
})
