import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMatchCompute } from './matchCompute.js'
import { BOTH, CPU, GPU, REASONS } from '../../core/computeDecision.js'
import { COMPUTE_TUNING } from '../../core/tuning.js'

const kept = vi.hoisted(() => ({ profile: null }))
vi.mock('../stepDecision.js', () => ({
  loadProfile: () => kept.profile,
  saveRates: (key, step, rates) => (kept.profile = { key, rates: { ...kept.profile?.rates, [step]: rates } }),
}))
beforeEach(() => {
  kept.profile = null
})

// A pair of 1000 × 1000 descriptors: 10⁶ comparisons.
const PAIR = 1e6
const IN_FLIGHT = 32

// A run on a computer whose GPU does a pair in `gpuMs` (with all pairs in flight counted
// in) and one CPU thread in `cpuMs`; 8 workers, 8 cores.
function setup({ gpuMs = 1, cpuMs = 1000, forced = null, share = 0.5, entry, resumed, verificationMs = 0 } = {}) {
  if (entry) kept.profile = { key: 'k', rates: { match: entry } }
  const clock = { t: 0 }
  const gpu = { compared: 0, lost: false }
  const gpuRun = {
    stats: () => ({ compared: gpu.compared, check: { nA: 1000, nB: 1000, cpuMs, full: true } }),
    lost: () => gpu.lost,
  }
  const log = vi.fn()
  const compute = createMatchCompute({
    gpuRun,
    processors: [GPU, CPU],
    cpuMatch: async () => ({ matches: [], count: 0 }),
    machine: { name: 'test gpu', key: 'k' },
    setup: { flags: COMPUTE_TUNING, budget: { forced, gpuShare: share } },
    resumed,
    poolSize: 8,
    cores: 8,
    log,
    now: () => clock.t,
  })
  compute.setInFlight(IN_FLIGHT)
  // `n` GPU pairs end, one every `ms`.
  const gpuPairs = (n, ms = gpuMs) => {
    for (let i = 0; i < n; i++) {
      clock.t += ms
      gpu.compared += PAIR
      compute.pairDone(GPU, { verificationMs })
    }
  }
  return { compute, gpu, clock, log, gpuPairs }
}

const CPU_DESC = new Uint8Array(128 * 1000)
// The CPU takes `n` pairs, one a lane, and they end.
const cpuPairs = async (compute, n) => {
  const routes = Array.from({ length: n }, () => compute.route(CPU))
  for (const route of routes) {
    await route.match(CPU_DESC, CPU_DESC, { dim: 128 }, {})
    compute.pairDone(CPU, {})
  }
}

describe('createMatchCompute, with no rates kept', () => {
  it.each([
    // [name, the computer, the backend after the first window, the CPU's lanes then]
    ['a GPU far faster stays alone', { gpuMs: 2, cpuMs: 1000 }, GPU, 0],
    ['a CPU far faster takes over from the GPU', { gpuMs: 500, cpuMs: 10 }, CPU, 8],
    ['a weak GPU is joined by the workers it leaves free', { gpuMs: 10, cpuMs: 200 }, BOTH, 7],
    [
      'verification that keeps workers busy leaves the CPU fewer',
      { gpuMs: 10, cpuMs: 200, verificationMs: 25 },
      BOTH,
      4,
    ],
    [
      'verification that keeps every worker busy leaves no split',
      { gpuMs: 10, cpuMs: 200, verificationMs: 75 },
      GPU,
      0,
    ],
    ['a CPU check over its time limit gets no rate', { gpuMs: 500, cpuMs: 20_000 }, GPU, 0],
  ])('%s', (_name, computer, backend, cpuLanes) => {
    const { compute, gpuPairs } = setup(computer)
    expect(compute.backend).toBe(GPU)
    // The first pair ends after a long wait behind the others: no rate is taken from it.
    gpuPairs(1, 3000)
    expect(compute.backend).toBe(GPU)
    gpuPairs(600)
    expect(compute.backend).toBe(backend)
    expect(compute.lanes().cpu).toBe(cpuLanes)
    expect(compute.lanes().gpu).toBe(backend === CPU ? 0 : IN_FLIGHT - cpuLanes)
    expect(kept.profile.rates.match.gpu).toBeCloseTo((PAIR * 1000) / computer.gpuMs, -3)
  })

  it('drops a split that is not faster once it has timed both at once, and keeps that', async () => {
    const { compute, gpu, clock, gpuPairs } = setup({ gpuMs: 10, cpuMs: 200 })
    // The window starts at the first pair after the check, and takes a second.
    gpuPairs(101)
    expect(compute.split()).toEqual({ gpuShare: null })
    // Beside the CPU the GPU is slowed to less than the two would add.
    await cpuPairs(compute, 7)
    clock.t += 2000
    gpu.compared += PAIR
    compute.pairDone(GPU, {})
    expect(compute.backend).toBe(GPU)
    expect(compute.split()).toBeUndefined()
    const { both, cpu } = kept.profile.rates.match
    expect(both).toEqual({ gpu: PAIR / 2, cpu: (7 * PAIR) / 2 })
    expect(cpu).toBe(40 * PAIR)
    // The next run starts with that.
    expect(setup({ entry: kept.profile.rates.match }).compute.backend).toBe(GPU)
  })

  it('keeps no rate of a split that the last pairs gave nothing to time', () => {
    const { gpuPairs } = setup({ gpuMs: 10, cpuMs: 200 })
    gpuPairs(101)
    // The CPU takes no pair: the GPU ends the pass alone, past the limit.
    gpuPairs(1200)
    expect(kept.profile.rates.match.both).toBeUndefined()
  })

  it('counts each processor and names the reason', async () => {
    const { compute, gpuPairs } = setup({ gpuMs: 10, cpuMs: 200 })
    gpuPairs(150)
    await cpuPairs(compute, 1)
    expect(compute.units()).toEqual({ gpu: 150, cpu: 1 })
    expect(compute.summary()).toContain('150 pairs on the GPU, 1 on the CPU; adapter test gpu, 8 workers')
    expect(compute.summary()).toContain(`(reason ${REASONS.splitFaster})`)
  })

  it('leaves the last pairs to a GPU that would do them before a CPU thread did one', () => {
    const { compute, gpuPairs } = setup({ gpuMs: 10, cpuMs: 200 })
    gpuPairs(150)
    // 20 GPU pairs a CPU pair.
    expect(compute.cpuTakes(21)).toBe(true)
    expect(compute.cpuTakes(20)).toBe(false)
  })

  it('moves to the CPU when the GPU is lost, whatever was decided', () => {
    const { compute, gpu } = setup()
    gpu.lost = true
    expect(compute.lanes()).toEqual({ gpu: 0, cpu: 8 })
    expect(compute.backend).toBe(CPU)
    expect(compute.route(CPU)).toBeNull()
  })
})

describe('createMatchCompute, with kept rates, a flag or a journal', () => {
  it.each([
    // [name, setup, backend at the start, after the first window]
    ['the CPU is faster', { entry: { gpu: 1, cpu: 100 } }, CPU, CPU],
    ['the GPU is faster', { entry: { gpu: 100, cpu: 1 } }, GPU, GPU],
    ['a split starts once the free workers are known', { entry: { gpu: 100, cpu: 50 } }, GPU, BOTH],
    ['a forced CPU', { forced: CPU, entry: { gpu: 100, cpu: 1 } }, CPU, CPU],
    ['a forced GPU', { forced: GPU, entry: { gpu: 1, cpu: 100 } }, GPU, GPU],
    ['a continued run keeps its split', { resumed: { gpuShare: null }, entry: { gpu: 100, cpu: 1 } }, GPU, BOTH],
  ])('%s', (_name, computer, start, after) => {
    const before = computer.entry
    const { compute, gpuPairs } = setup({ gpuMs: 10, ...computer })
    expect(compute.backend).toBe(start)
    if (computer.resumed) expect(compute.split()).toEqual(computer.resumed)
    if (start !== CPU) gpuPairs(150)
    expect(compute.backend).toBe(after)
    expect(kept.profile.rates.match.gpu).toBe(before.gpu)
  })

  it('splits by the forced share from the start, and measures nothing', () => {
    const { compute, gpuPairs } = setup({ forced: BOTH, share: 0.25 })
    expect(compute.lanes()).toEqual({ gpu: IN_FLIGHT - 6, cpu: 6 })
    expect(compute.gpuShare()).toBe(0.25)
    expect(compute.cpuTakes(1)).toBe(true)
    gpuPairs(2000)
    expect(kept.profile).toBeNull()
  })

  it('does not split when one pair at a time is all the memory holds', () => {
    const { compute } = setup({ forced: BOTH })
    compute.setInFlight(1)
    expect(compute.lanes()).toEqual({ gpu: 1, cpu: 0 })
  })
})
