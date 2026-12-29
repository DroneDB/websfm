import { describe, it, expect } from 'vitest'
import {
  CPU,
  GPU,
  REASONS,
  chooseDepthMethod,
  decide,
  decideAfterCheck,
  leastCpuRate,
  measuringPays,
} from './computeDecision.js'

const WORK = { units: 100 }
const rates = (gpu, cpu, extra = {}) => ({ rates: { texture: { gpu, cpu, ...extra } } })

const KEEPS = { keepsChoice: true }
const onCpu = { key: 'v|a|b|e', chosen: { 'v|a': { texture: [{ backend: CPU }] } } }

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
    ['equal estimates', {}, rates(50, 50), {}, { backend: CPU, reason: REASONS.equalRates }],
    // A work that keeps its processor: only a clear margin (1.7 times) changes it.
    ['keeps: a CPU as fast', KEEPS, rates(50, 50), {}, { backend: GPU, reason: REASONS.equalRates }],
    ['keeps: a CPU a little faster', KEEPS, rates(100, 169), {}, { backend: GPU, reason: REASONS.withinMargin }],
    ['keeps: a CPU clearly faster', KEEPS, rates(100, 171), {}, { backend: CPU, reason: REASONS.cpuFaster }],
    [
      'keeps the CPU: a GPU a little faster',
      KEEPS,
      { ...rates(169, 100), ...onCpu },
      {},
      { backend: CPU, reason: REASONS.withinMargin },
    ],
    [
      'keeps the CPU: a GPU clearly faster',
      KEEPS,
      { ...rates(171, 100), ...onCpu },
      {},
      { backend: GPU, reason: REASONS.gpuFaster },
    ],
    [
      'keeps: rates of a mesh near this one do not count',
      { ...KEEPS, unitCost: { gpu: 1, cpu: 1.01e6 } },
      { ...rates(4, 100, { unitCost: { gpu: 1, cpu: 1e6 } }) },
      {},
      { backend: GPU, probe: true, reason: REASONS.noProfile },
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
      'rates of a smaller mesh, near this one: converted',
      { unitCost: { gpu: 1, cpu: 1e6 }, workers: 8 },
      rates(100, 150, { unitCost: { gpu: 1, cpu: 5e5 }, workers: 8 }),
      {},
      { backend: GPU, probe: false, estimateS: 1, reason: REASONS.gpuFaster },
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
      { unitCost: { gpu: 1, cpu: 1e6 } },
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
      { gpuTooSmall: true },
      null,
      { forced: GPU },
      { backend: GPU, reason: REASONS.forced },
    ],
    [
      'a forced processor that is not there',
      { processors: [CPU] },
      null,
      { forced: GPU },
      { backend: CPU, reason: REASONS.forcedUnavailable },
    ],
    ['no GPU', { processors: [CPU] }, null, {}, { backend: CPU, probe: true, reason: REASONS.noGpu }],
    ['no CPU path', { processors: [GPU] }, null, {}, { backend: GPU, probe: true, reason: REASONS.noCpu }],
    [
      'a GPU too small also in the smallest tiles, however fast',
      { gpuTooSmall: true },
      rates(100, 1),
      {},
      { backend: CPU, reason: REASONS.gpuTooSmall },
    ],
    [
      // The step's plan decides: what the profile keeps can be less than the GPU has.
      'no limit in what the profile keeps of the GPU memory',
      { batch: 4, workers: 7, tilePx: 512 },
      { gpu: { usableVramBytes: 1, atLeast: true, maxBufferBytes: 1 }, ...rates(100, 1) },
      {},
      { backend: GPU, batch: 4, workers: 7, tilePx: 512 },
    ],
    [
      'the CPU did not finish its unit in time: the GPU',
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

  // A speed that could not be told in the time: what was not reached, and no time from it.
  it.each([
    ['a slow GPU without a speed beside a slow CPU', rates(null, 10, { late: { gpu: 5 } }), GPU, REASONS.gpuUntimed],
    ['beside a CPU far past what it did not reach', rates(null, 21, { late: { gpu: 5 } }), CPU, REASONS.onlyRate],
    ['with no call cut short', rates(null, 1e9, { late: { gpu: Infinity } }), GPU, REASONS.gpuUntimed],
    ['neither with a speed', rates(null, null, { late: { gpu: 5, cpu: 1 } }), GPU, REASONS.gpuUntimed],
    ['a CPU without a speed', rates(10, null, { late: { cpu: 5 } }), GPU, REASONS.onlyRate],
  ])('goes by a processor that gave no speed: %s', (_, profile, backend, reason) => {
    const got = decide('texture', WORK, profile)
    expect([got.backend, got.reason, got.atLeast]).toEqual([backend, reason, false])
    if (reason === REASONS.gpuUntimed) expect(got.estimateS).toBeNull()
  })

  it('refuses a step it does not know', () => {
    expect(() => decide('mesh', WORK, null)).toThrow(/unknown step/)
  })
})

// A step whose results are the same on both and that keeps to the GPU by rule, with nothing
// remembered: matching.
describe('decide for a step that stays on the GPU', () => {
  const work = { ...WORK, equalResults: true, stays: GPU }
  it.each([
    // [name, the rates, budget, expected]
    ['nothing measured: the GPU, to measure', null, {}, { backend: GPU, probe: true, reason: REASONS.noProfile }],
    ['the GPU is faster', rates(100, 20), {}, { backend: GPU, reason: REASONS.gpuFaster }],
    ['the two are equal', rates(100, 100), {}, { backend: GPU, reason: REASONS.equalRates }],
    ['the CPU is nearly equal, a little faster', rates(100, 169), {}, { backend: GPU, reason: REASONS.withinMargin }],
    ['the CPU is clearly faster', rates(100, 171), {}, { backend: CPU, reason: REASONS.cpuFaster }],
    ['only the CPU has a rate', rates(null, 100), {}, { backend: CPU, reason: REASONS.onlyRate }],
    ['only the GPU has a rate', rates(100, null), {}, { backend: GPU, reason: REASONS.onlyRate }],
    ['forced to the GPU', rates(1, 100), { forced: GPU }, { backend: GPU, probe: false, reason: REASONS.forced }],
    ['forced to the CPU', null, { forced: CPU }, { backend: CPU, probe: false, reason: REASONS.forced }],
  ])('%s', (_, profile, budget, expected) => {
    expect(decide('match', work, profile && { rates: { match: profile.rates.texture } }, budget)).toMatchObject(
      expected,
    )
  })

  it('moves the units that remain to a CPU that its first units show as clearly faster', () => {
    const check = (cpu) => decideAfterCheck('match', work, { rates: { match: { gpu: 100, cpu } } }, {}, GPU)
    expect([check(169).backend, check(171).backend]).toEqual([GPU, CPU])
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
    ['a work that keeps the GPU', KEEPS, null],
    ['a work that keeps the CPU', KEEPS, onCpu],
    ['any other', {}, null],
  ])('is where the decision turns: %s', (_, work, profile) => {
    const input = { ...WORK, ...work }
    const least = leastCpuRate('texture', input, profile, 100)
    const backendAt = (cpu) => decide('texture', input, { ...profile, ...rates(100, cpu) }).backend
    expect([0.99, 1.01].map((f) => backendAt(f * least))).toEqual([GPU, CPU])
  })
})

describe('decideAfterCheck', () => {
  it.each([
    [
      'equal results: the rest move to the faster',
      { equalResults: true },
      rates(4, 100),
      { backend: CPU, reason: REASONS.cpuFaster },
    ],
    [
      'different results: the run stays where it started',
      {},
      rates(4, 100),
      { backend: GPU, reason: REASONS.resultsDiffer, estimateS: 25 },
    ],
    [
      'different results, but no unit in the time limit: the run leaves it',
      {},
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
      { full: { units: 1, gpuTooSmall: true }, fast: WORK },
      null,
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
