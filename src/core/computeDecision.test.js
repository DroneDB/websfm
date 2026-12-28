import { describe, it, expect } from 'vitest'
import {
  BOTH,
  CPU,
  GPU,
  REASONS,
  chooseDepthMethod,
  decide,
  decideAfterCheck,
  leastCpuRate,
  measuringPays,
  onGpuUnit,
} from './computeDecision.js'

const WORK = { units: 100 }
const rates = (gpu, cpu, extra = {}) => ({ rates: { texture: { gpu, cpu, ...extra } } })

const chose = (entry) => ({ key: 'v|a|b|e', chosen: { 'v|a': { texture: [entry] } } })

describe('decide', () => {
  it.each([
    // [name, work, profile, budget, expected]
    ['no profile: the GPU, to measure', {}, null, {}, { backend: GPU, probe: true, reason: REASONS.noProfile }],
    [
      'no entry for this step',
      {},
      { rates: { match: { gpu: 1, cpu: 9 } } },
      {},
      { backend: GPU, probe: true, reason: REASONS.noProfile },
    ],
    ['the GPU is faster', {}, rates(100, 4), {}, { backend: GPU, estimateS: 1, reason: REASONS.gpuFaster }],
    ['the CPU is faster', {}, rates(4, 100), {}, { backend: CPU, estimateS: 1, reason: REASONS.cpuFaster }],
    [
      'equal estimates, equal results',
      { split: false, equalResults: true },
      rates(50, 50),
      {},
      { backend: CPU, reason: REASONS.equalRates },
    ],
    // Results that differ: only a clear margin (1.7 times) changes the processor.
    ['a CPU as fast', { split: false }, rates(50, 50), {}, { backend: GPU, reason: REASONS.equalRates }],
    ['a CPU a little faster', { split: false }, rates(100, 169), {}, { backend: GPU, reason: REASONS.withinMargin }],
    ['a CPU clearly faster', { split: false }, rates(100, 171), {}, { backend: CPU, reason: REASONS.cpuFaster }],
    [
      'chosen before: the CPU, and a GPU a little faster',
      { split: false },
      { ...rates(169, 100), ...chose({ backend: CPU }) },
      {},
      { backend: CPU, reason: REASONS.withinMargin },
    ],
    [
      'chosen before: the CPU, and a GPU clearly faster',
      { split: false },
      { ...rates(171, 100), ...chose({ backend: CPU }) },
      {},
      { backend: GPU, reason: REASONS.gpuFaster },
    ],
    [
      'chosen before for a much larger mesh',
      { split: false, unitCost: { gpu: 1, cpu: 1 } },
      { ...rates(100, 150), ...chose({ backend: CPU, unitCost: { gpu: 1, cpu: 3 } }) },
      {},
      { backend: GPU, reason: REASONS.withinMargin },
    ],
    // (100 units of a slow GPU that makes 200 a second: 0.5 s)
    [
      'too small to be measured',
      { slowGpuRate: 200 },
      null,
      {},
      { backend: GPU, probe: false, reason: REASONS.smallRun },
    ],
    [
      'too small to be measured, whatever a larger run found',
      { slowGpuRate: 200 },
      rates(1, 100),
      {},
      { backend: GPU, reason: REASONS.smallRun },
    ],
    [
      'too small to be measured, on a GPU that failed',
      { slowGpuRate: 200 },
      rates(null, null, { failed: { gpu: 'no memory' } }),
      {},
      { backend: CPU, reason: REASONS.gpuFailed },
    ],
    [
      'a split at exactly 5 %',
      {},
      rates(100, 5),
      {},
      { backend: BOTH, gpuShare: 100 / 105, estimateS: 100 / 105, reason: REASONS.splitFaster },
    ],
    ['a split just under 5 %', {}, rates(100, 4.99), {}, { backend: GPU, reason: REASONS.gpuFaster }],
    [
      'equal results: one shared queue',
      { equalResults: true },
      rates(60, 40),
      {},
      { backend: BOTH, gpuShare: null, estimateS: 1 },
    ],
    [
      'the measured rates of the split, not the sum of the single ones',
      {},
      rates(100, 80, { both: { gpu: 70, cpu: 30 } }),
      {},
      { backend: GPU, reason: REASONS.gpuFaster },
    ],
    [
      'rates of a smaller mesh, near this one: converted',
      { unitCost: { gpu: 1, cpu: 1e6 }, workers: 8 },
      rates(100, 150, { unitCost: { gpu: 1, cpu: 5e5 }, workers: 8 }),
      {},
      { backend: BOTH, probe: false, gpuShare: 100 / 175 },
    ],
    [
      'rates of a much smaller mesh: measured again',
      { unitCost: { gpu: 1, cpu: 4e6 }, workers: 8 },
      rates(4, 100, { unitCost: { gpu: 1, cpu: 5e4 }, workers: 8 }),
      {},
      { backend: GPU, probe: true, estimateS: null, reason: REASONS.noProfile },
    ],
    [
      'the entry of the mesh nearest to this one',
      { unitCost: { gpu: 1, cpu: 1e6 }, split: false },
      rates(9, 1, {
        unitCost: { gpu: 1, cpu: 1.9e6 },
        others: [
          { gpu: 5, cpu: 50, unitCost: { gpu: 1, cpu: 1e6 } },
          { gpu: 9, cpu: 1, unitCost: { gpu: 1, cpu: 6e5 } },
        ],
      }),
      {},
      { backend: CPU, estimateS: 2 },
    ],
    [
      'a GPU that failed when it was measured',
      {},
      rates(null, null, { failed: { gpu: 'no memory' } }),
      {},
      { backend: CPU, probe: false, estimateS: null, reason: REASONS.gpuFailed },
    ],
    [
      'rates of another number of workers: measured again',
      { workers: 7 },
      rates(4, 100, { workers: 8 }),
      {},
      { backend: GPU, probe: true, reason: REASONS.noProfile },
    ],
    ['a step that cannot split', { split: false }, rates(60, 40), {}, { backend: GPU, gpuShare: null }],
    [
      'the two do not fit in RAM together',
      { ramBytes: { gpu: 6, cpu: 6 } },
      rates(60, 40),
      { freeRamBytes: 10 },
      { backend: GPU },
    ],
    [
      'only the CPU fits',
      { ramBytes: { gpu: 20, cpu: 6 } },
      rates(60, 4),
      { freeRamBytes: 10 },
      { backend: CPU, reason: REASONS.ramLimit },
    ],
    [
      'only the GPU fits',
      { ramBytes: { gpu: 6, cpu: 20 } },
      rates(4, 60),
      { freeRamBytes: 10 },
      { backend: GPU, reason: REASONS.ramLimit },
    ],
    [
      'no profile and the GPU part does not fit',
      { ramBytes: { gpu: 20, cpu: 6 } },
      null,
      { freeRamBytes: 10 },
      { backend: CPU, probe: true, reason: REASONS.ramLimit },
    ],
    [
      'nothing fits',
      { ramBytes: { gpu: 20, cpu: 30 } },
      rates(4, 60),
      { freeRamBytes: 10 },
      { backend: GPU, reason: REASONS.ramShort },
    ],
    [
      'forced over a faster processor',
      {},
      rates(100, 4),
      { forced: CPU },
      { backend: CPU, estimateS: 25, probe: false, reason: REASONS.forced },
    ],
    ['forced with no profile: no probe', {}, null, { forced: GPU }, { backend: GPU, probe: false }],
    [
      'forced over a GPU that is too small',
      { vramItemBytes: 9 },
      { gpu: { usableVramBytes: 8 } },
      { forced: GPU },
      { backend: GPU, reason: REASONS.forced },
    ],
    ['a forced split', {}, null, { forced: BOTH, gpuShare: 0.25 }, { backend: BOTH, gpuShare: 0.25 }],
    [
      'a forced split with no GPU',
      { processors: [CPU] },
      null,
      { forced: BOTH },
      { backend: CPU, reason: REASONS.forcedUnavailable },
    ],
    ['no GPU', { processors: [CPU] }, null, {}, { backend: CPU, probe: true, reason: REASONS.noGpu }],
    ['no CPU path', { processors: [GPU] }, null, {}, { backend: GPU, probe: true, reason: REASONS.noCpu }],
    [
      'an item larger than the VRAM',
      { vramItemBytes: 9 },
      { gpu: { usableVramBytes: 8 } },
      {},
      { backend: CPU, reason: REASONS.gpuTooSmall },
    ],
    [
      'a buffer larger than the GPU takes',
      { largestBufferBytes: 9 },
      { gpu: { maxBufferBytes: 8 } },
      {},
      { backend: CPU, reason: REASONS.gpuTooSmall },
    ],
    [
      'fewer items in flight when the VRAM holds fewer',
      { vramItemBytes: 3, batch: 4, workers: 7, tilePx: 512 },
      { gpu: { usableVramBytes: 8 }, ...rates(100, 1) },
      {},
      { backend: GPU, batch: 2, workers: 7, tilePx: 512 },
    ],
    [
      'the CPU did not finish its unit in time: no part in a split',
      {},
      rates(10, null, { atMost: { cpu: 0.1 } }),
      {},
      { backend: GPU, atLeast: false, reason: REASONS.onlyRate },
    ],
    ['the GPU has no rate', {}, rates(null, 10), {}, { backend: CPU, reason: REASONS.onlyRate }],
    [
      'no rate at all: the start processor, with a lower bound of the time',
      {},
      rates(null, null, { atMost: { gpu: 0.5 } }),
      {},
      { backend: GPU, estimateS: 200, atLeast: true, reason: REASONS.noRate },
    ],
  ])('%s', (_, work, profile, budget, expected) => {
    const input = { ...WORK, ...work }
    const got = decide('texture', input, profile, budget)
    expect(got).toMatchObject(expected)
    expect(decide('texture', input, profile, budget)).toEqual(got)
  })

  it('refuses a step it does not know', () => {
    expect(() => decide('mesh', WORK, null)).toThrow(/unknown step/)
  })
})

describe('measuringPays', () => {
  // A photo of 1,536 pixels; a slow GPU makes 55 a second.
  const photos = (units, more) => ({ units, unitCost: { gpu: 1536 ** 2 }, slowGpuRate: 1.3e8, ...more })
  it.each([
    ['a small block', photos(77), false],
    ['a block just too small', photos(133), false],
    ['a block just large enough', photos(134), true],
    ['a small block with a larger grid', photos(77, { unitCost: { gpu: 3072 ** 2 } }), true],
    ['a cheaper measurement', photos(77, { measureCostS: 0.5 }), true],
    ['a smaller margin wins less', photos(134, { switchMargin: 0.3 }), false],
    ['a step that knows no slow rate', { units: 1 }, true],
  ])('%s', (_, work, pays) => {
    expect(measuringPays(work)).toBe(pays)
  })
})

describe('leastCpuRate', () => {
  it.each([
    ['results that differ', { split: false }],
    ['equal results', { split: false, equalResults: true }],
  ])('is where the CPU chosen before ends for the smallest mesh with these rates: %s', (_, more) => {
    const mesh = (cpu) => ({ ...WORK, ...more, unitCost: { gpu: 1, cpu } })
    const least = leastCpuRate(mesh(2), 100)
    const backendAt = (cpu) => {
      const profile = { ...chose({ backend: CPU, ...mesh(1) }), ...rates(100, cpu, mesh(2)) }
      return decide('texture', mesh(1), profile).backend
    }
    expect([0.99, 1.01].map((f) => backendAt(f * least))).toEqual([GPU, CPU])
  })
})

describe('decideAfterCheck', () => {
  it.each([
    [
      'equal results: the rest move to the faster',
      { equalResults: true, split: false },
      rates(4, 100),
      { backend: CPU, reason: REASONS.cpuFaster },
    ],
    [
      'different results: the run stays where it started',
      { split: false },
      rates(4, 100),
      { backend: GPU, reason: REASONS.resultsDiffer, estimateS: 25 },
    ],
    [
      'different results, but no unit in the time limit: the run leaves it',
      { split: false },
      rates(null, 100, { atMost: { gpu: 0.1 } }),
      { backend: CPU, reason: REASONS.onlyRate, estimateS: 1 },
    ],
  ])('%s', (_, work, profile, expected) => {
    expect(decideAfterCheck('texture', { ...WORK, ...work }, profile, {}, GPU)).toMatchObject(expected)
  })
})

describe('chooseDepthMethod', () => {
  const work = { full: WORK, fast: WORK }
  const depth = (gpu, cpu) => ({ rates: { 'depth-full': { gpu, cpu }, 'depth-fast': { gpu, cpu: 10 * cpu } } })
  it.each([
    ['auto, the GPU is faster', 'auto', work, depth(100, 1), {}, 'full', GPU, null],
    ['auto, both', 'auto', work, depth(100, 50), {}, 'full', BOTH, null],
    ['auto, no profile yet', 'auto', work, null, {}, 'full', GPU, null],
    ['auto, the CPU is faster for Full', 'auto', work, depth(1, 100), {}, 'fast', CPU, REASONS.cpuFaster],
    [
      'auto, no GPU',
      'auto',
      { full: { units: 1, processors: [CPU] }, fast: { units: 1, processors: [CPU] } },
      null,
      {},
      'fast',
      CPU,
      REASONS.noGpu,
    ],
    [
      'auto, the GPU is too small',
      'auto',
      { full: { units: 1, vramItemBytes: 9 }, fast: WORK },
      { gpu: { usableVramBytes: 8 } },
      {},
      'fast',
      CPU,
      REASONS.gpuTooSmall,
    ],
    [
      'auto, Fast measured on photos far from these: still to be measured',
      'auto',
      { full: WORK, fast: { ...WORK, unitCost: { cpu: 9 } } },
      { rates: { 'depth-full': { gpu: 1, cpu: 100 }, 'depth-fast': { gpu: 1, cpu: 1, unitCost: { cpu: 1 } } } },
      {},
      'fast',
      CPU,
      REASONS.cpuFaster,
      true,
    ],
    ['Full as selected, on the CPU', 'full', work, depth(1, 100), {}, 'full', CPU, null],
    ['Fast as selected, on the GPU', 'fast', work, depth(100, 0.1), {}, 'fast', GPU, null],
    ['the forced processor of the method', 'full', work, depth(100, 1), { full: { forced: CPU } }, 'full', CPU, null],
  ])('%s', (_, selected, w, profile, budgets, method, backend, cause, probe) => {
    const got = chooseDepthMethod(selected, w, profile, budgets)
    expect(got).toMatchObject({ method, cause })
    expect(got.decision.backend).toBe(backend)
    if (probe != null) expect(got.decision.probe).toBe(probe)
  })
})

describe('onGpuUnit', () => {
  it.each([0, 0.25, 1 / 3, 0.5, 0.9, 1])('gives the GPU a share of %s of the units, spread evenly', (share) => {
    const n = 300
    const flags = Array.from({ length: n }, (_, i) => onGpuUnit(i, share))
    expect(Math.abs(flags.filter(Boolean).length - share * n)).toBeLessThanOrEqual(1)
    // Any run of units holds its share too, so no part of the block gets one processor.
    const part = flags.slice(100, 150).filter(Boolean).length
    expect(Math.abs(part - share * 50)).toBeLessThanOrEqual(1)
  })
})
