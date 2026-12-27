import { describe, it, expect } from 'vitest'
import { isSoftwareAdapter } from '../../../src/workers/gpu/softwareAdapter.js'
import {
  detectorInLine,
  expectedBackends,
  fallbackInLine,
  holdsGpu,
  isCpuPass,
  keptMapsInLine,
  missedWork,
  stageExpectation,
  stageFamily,
  usedBackend,
  wrongBackend,
} from './expectation.js'

describe('expectedBackends', () => {
  it('is WebGPU unless the config turns the GPU off or names a stage', () => {
    expect(expectedBackends({})).toEqual({ detect: 'webgpu', match: 'webgpu', depth: 'webgpu', texture: 'webgpu' })
    expect(expectedBackends({ gpu: false, expect: { depth: 'webgpu' } })).toEqual({
      detect: 'wasm',
      match: 'wasm',
      depth: 'webgpu',
      texture: 'wasm',
    })
    expect(() => expectedBackends({ expect: { dense: 'webgpu' } })).toThrow(/no such stage/)
    expect(() => expectedBackends({ expect: { match: 'gpu' } })).toThrow(/not one of/)
    expect(expectedBackends({ expect: { match: 'mixed' } }).match).toBe('mixed')
    expect([stageFamily('mesh'), stageFamily('match'), stageFamily('dense')]).toEqual(['texture', 'match', null])
  })
})

describe('stageExpectation', () => {
  const detect = (detector, cfg = {}) => stageExpectation('detect', { detector }, cfg)

  it('holds a learned detector to WebGPU, one without it to the processor, and SIFT to nothing', () => {
    expect(detect('superpoint')).toEqual({ family: 'detect', backend: 'webgpu' })
    expect(detect('aliked', { gpu: false })).toEqual({ family: 'detect', backend: 'wasm' })
    expect(detect('disk')).toEqual({ family: 'detect', backend: 'wasm' })
    expect(detect('disk', { expect: { detect: 'webgpu' } }).backend).toBe('webgpu')
    expect(detect('sift')).toBeNull()
    expect(stageExpectation('detect', undefined, {})).toBeNull()
    expect(stageExpectation('mesh', {}, { expect: { texture: 'wasm' } })).toEqual({
      family: 'texture',
      backend: 'wasm',
    })
  })
})

describe('stageExpectation of brute-force matching', () => {
  const forced = (match) => ({ compute: { force: { match } } })
  it.each([
    // [name, the stage's settings, the config, what it must use, whether it must keep the GPU]
    ['the app chooses', {}, {}, 'auto', true],
    ['no GPU', {}, { gpu: false }, 'wasm', false],
    ['forced on the GPU', forced('gpu'), {}, 'webgpu', true],
    ['forced on the processor', forced('cpu'), {}, 'wasm', false],
    ['a forced split', forced('both'), {}, 'mixed', true],
    ["the config's own word", {}, { expect: { match: 'webgpu' } }, 'webgpu', true],
    ['a learned matcher', { matcher: 'lightglue' }, {}, 'webgpu', true],
  ])('%s', (_name, settings, cfg, backend, gpu) => {
    const expectation = stageExpectation('match', settings, cfg)
    expect(expectation).toEqual({ family: 'match', backend })
    expect(holdsGpu(expectation)).toBe(gpu)
  })
})

describe('keptMapsInLine', () => {
  it.each([
    ['40 depth maps of 50 kept (cameras and settings unchanged); computing 10 maps', 40, 10],
    ['1 depth map of 2 kept (cameras and settings unchanged); computing 1 map', 1, 1],
    ['All 50 depth maps kept — their cameras and settings are unchanged, so there is nothing to compute', 50, 0],
  ])('%s', (line, keptMaps, computedMaps) => {
    expect(keptMapsInLine(line)).toEqual({ keptMaps, computedMaps })
  })

  it('reads nothing in another line', () => {
    expect(keptMapsInLine('Depth maps: 50 images — working ≤1224px')).toBeNull()
  })

  it('holds a stage to the maps its input is made for', () => {
    const want = { keptMaps: 40, computedMaps: 10 }
    expect(missedWork({ keptMaps: 40, computedMaps: 10 }, want)).toBeNull()
    expect(missedWork({ keptMaps: 40, computedMaps: 10 }, undefined)).toBeNull()
    expect(missedWork({ computedMaps: 50 }, want)).toBe('keptMaps is not logged, not 40, computedMaps is 50, not 10')
  })
})

describe('fallbackInLine', () => {
  it.each([
    ['detect', 'SuperPoint: first run — backend wasm (CPU; WebGPU via ORT is Chromium-only for now — use Chrome)'],
    ['detect', 'ALIKED: WebGPU path failed at 4000×3000 (std::bad_alloc) — falling back to CPU WASM for inputs …'],
    ['depth', 'Depth maps: backend = WASM (CPU)'],
    ['depth', 'Depth maps: GPU requested but no adapter — using WASM (CPU)'],
    ['depth', 'Depth maps: GPU error on a.jpg (lost) — this map on the CPU (WASM); the next tries the GPU again'],
    ['depth', 'Depth maps: the GPU took 9.0 s per megapixel, the CPU 1.0 s — the rest run on the CPU'],
    ['match', 'GPU matching failed on a pair: lost; the pair is matched on the CPU (WASM), later failures are counted'],
    ['match', 'The GPU is not available (no WebGPU adapter): nearest neighbours are matched on the CPU (WASM)'],
    ['texture', 'Texture: WebGPU unavailable, depth pass on the CPU'],
    ['texture', 'Texture: GPU depth pass failed (lost); using the CPU'],
  ])('sees a %s stage leave the GPU: %s', (family, message) => {
    expect(fallbackInLine(message, isSoftwareAdapter)).toEqual({ family })
  })

  it('lets the pass over photos detected anew run on the processor, and nothing else', () => {
    const wasm = 'Backend = WASM (CPU) — enable "Use GPU" in Settings ▸ Compute for the WebGPU matcher'
    const stage = {}
    expect(isCpuPass(stage, wasm)).toBe(false)
    expect(isCpuPass(stage, '2 images are still apart — detecting 2 images again at full size (≤4896 px, tiled')).toBe(
      false,
    )
    expect(isCpuPass(stage, wasm)).toBe(true)
    expect(isCpuPass(stage, 'GPU matching failed on a pair: lost; the pair is matched on the CPU (WASM)')).toBe(false)
  })

  it('sees a software adapter behind a GPU backend', () => {
    const line = 'Depth maps: backend = WebGPU (google swiftshader) — multi-source PatchMatch (experimental)'
    expect(fallbackInLine(line, isSoftwareAdapter)).toMatchObject({ family: 'depth', software: 'google swiftshader' })
    expect(fallbackInLine('GPU matching: backend = WebGPU (mesa llvmpipe) — …', isSoftwareAdapter)).toMatchObject({
      family: 'match',
    })
  })

  it('reads the backend of a learned detector', () => {
    const line = (backend) => `SuperPoint: first run — backend ${backend}; fetching model…`
    expect(detectorInLine(line('webgpu'))).toEqual({ detector: 'SuperPoint', backend: 'webgpu' })
    expect(detectorInLine(line('wasm'))).toEqual({ detector: 'SuperPoint', backend: 'wasm' })
    expect(detectorInLine('SIFT start: a.jpg')).toBeNull()
  })

  it.each([
    'SuperPoint: first run — backend webgpu; fetching model…',
    'Depth maps: backend = WebGPU (nvidia blackwell) — multi-source PatchMatch (experimental)',
    'Depth maps: a map took 9.0 s on the GPU — the next is computed on the CPU to compare',
    'Depth maps: the CPU was on course to take 90 s for this map, the GPU 9.0 s — the rest stay on the GPU',
    'GPU validate (full match, 9×9 kp): WASM 1 / GPU 1 matches — PASS; GPU 1.0 ms vs WASM 2 ms',
    'Texture: GPU validate ok — 99.00 % of covered pixels agree with the CPU pass',
    // The app put the run on the processor, or a flag did: it says so first.
    'Backend = WASM (CPU)',
  ])('lets the checks against the processor be: %s', (message) => {
    expect(fallbackInLine(message, isSoftwareAdapter)).toBeNull()
  })
})

describe('the backend a stage used', () => {
  it.each([
    ['detect', { detect: ['webgpu'] }, 'webgpu'],
    ['detect', { detect: ['webgpu', 'wasm'] }, 'mixed'],
    ['detect', { detect: [] }, null],
    ['match', { match: { backend: 'gpu' } }, 'webgpu'],
    ['match', { match: { backend: 'gpu→wasm' } }, 'mixed'],
    ['match', { match: { backend: 'gpu+wasm' } }, 'mixed'],
    ['match', { learned: true }, 'webgpu'],
    ['depth', { depth: [{ backend: 'gpu' }, { backend: 'gpu' }] }, 'webgpu'],
    ['depth', { depth: [{ backend: 'gpu' }, { backend: 'wasm' }] }, 'mixed'],
    ['depth', { depth: [] }, null],
    ['texture', { texture: ['on', 'check'] }, 'webgpu'],
    ['texture', { texture: ['on', 'off'] }, 'mixed'],
    ['texture', { texture: ['check'] }, 'wasm'],
  ])('%s with %o is %s', (family, evidence, used) => {
    expect(usedBackend(family, evidence)).toBe(used)
  })

  it('passes only what was expected, or a mesh with nothing to show', () => {
    expect(wrongBackend('depth', 'webgpu', 'webgpu')).toBeNull()
    expect(wrongBackend('depth', 'webgpu', 'mixed')).toMatch(/used mixed/)
    expect(wrongBackend('match', 'wasm', 'webgpu')).toMatch(/used webgpu/)
    for (const used of ['webgpu', 'wasm', 'mixed']) expect(wrongBackend('match', 'auto', used)).toBeNull()
    expect(wrongBackend('match', 'auto', null)).toMatch(/nothing shows/)
    expect(wrongBackend('depth', 'webgpu', null)).toMatch(/nothing shows/)
    expect(wrongBackend('mesh', 'webgpu', null)).toBeNull()
    expect(wrongBackend('texture', 'wasm', null)).toBeNull()
  })
})
