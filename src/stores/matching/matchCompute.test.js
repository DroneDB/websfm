import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createMatchCompute } from './matchCompute.js'
import { BOTH, CPU, GPU, REASONS } from '../../core/computeDecision.js'
import { withRates } from '../../core/machineProfile.js'
import { COMPUTE_TUNING } from '../../core/tuning.js'

const kept = vi.hoisted(() => ({ profile: null }))
vi.mock('../stepDecision.js', () => ({
  loadProfile: () => kept.profile,
  saveRates: (key, step, rates, work) => (kept.profile = withRates(kept.profile, key, step, rates, '', work)),
}))
beforeEach(() => {
  kept.profile = null
})

// A pair of 1000 × 1000 descriptors: 10⁶ comparisons. The run's pairs are all of that
// size, so a rate is in such pairs each second.
const PAIR = 1e6
const IN_FLIGHT = 32

// A run on a computer whose GPU does a pair in `gpuMs` (with all pairs in flight counted
// in) and one CPU thread in `cpuMs`; 8 workers, 8 cores.
function setup({
  gpuMs = 1,
  cpuMs = 1000,
  forced = null,
  share = 0.5,
  entry,
  resumed,
  equalResults,
  gated,
  verificationMs = 0,
  pairCost = PAIR,
} = {}) {
  if (entry) kept.profile = { key: 'k', rates: { match: entry } }
  const clock = { t: 0 }
  const gpu = { compared: 0, matched: 0, lost: false }
  const gpuRun = {
    stats: () => ({ compared: gpu.compared, matched: gpu.matched, check: { nA: 1000, nB: 1000, cpuMs, full: true } }),
    lost: () => gpu.lost,
  }
  const log = vi.fn()
  const compute = createMatchCompute({
    gpuRun,
    processors: [GPU, CPU],
    cpuMatch: async () => ({ matches: [], count: 0 }),
    machine: { name: 'test gpu', key: 'k' },
    setup: { flags: COMPUTE_TUNING, budget: { forced, gpuShare: share } },
    pairCount: 1000,
    comparisons: 1000 * pairCost,
    resumed,
    equalResults,
    gated,
    poolSize: 8,
    cores: 8,
    log,
    now: () => clock.t,
  })
  compute.setInFlight(IN_FLIGHT)
  // `n` GPU pairs end, one every `ms`.
  const gpuPairs = (n, ms = gpuMs, size = 1) => {
    for (let i = 0; i < n; i++) {
      clock.t += ms
      gpu.compared += size * PAIR
      gpu.matched++
      compute.pairDone(GPU, { verificationMs, matchedOn: GPU })
    }
  }
  return { compute, gpu, clock, log, gpuPairs }
}

const CPU_DESC = new Uint8Array(128 * 1000)
// The CPU takes `n` pairs, one a lane, and they end `ms` later, the GPU having done `gpu`
// pairs meanwhile.
const cpuPairs = async (run, n, { ms = 0, gpu = 0 } = {}) => {
  const { compute, clock } = run
  const routes = Array.from({ length: n }, () => compute.route(CPU))
  for (const route of routes) await route.match(CPU_DESC, CPU_DESC, { dim: 128 }, {})
  clock.t += ms
  run.gpu.compared += gpu * PAIR
  for (let i = 0; i < n; i++) compute.pairDone(CPU, { matchedOn: CPU })
}
// The first batch: its window starts at the first pair after the check, and takes a second
// and as many pairs as are in flight, ten seconds at most.
const firstBatch = ({ gpuPairs }, gpuMs) =>
  gpuPairs(1 + Math.min(Math.max(IN_FLIGHT, Math.ceil(1000 / gpuMs)), Math.ceil(10_000 / gpuMs)))
const keptRates = () => kept.profile?.rates.match

describe('createMatchCompute, with no rates kept', () => {
  it.each([
    // [name, the computer, what runs after the first batch, the CPU's lanes then]
    ['a GPU far faster stays alone', { gpuMs: 2, cpuMs: 1000 }, GPU, 0],
    ['a CPU far faster is tried beside the GPU', { gpuMs: 500, cpuMs: 10 }, BOTH, 7],
    ['a CPU that could help is tried on the workers the GPU leaves free', { gpuMs: 10, cpuMs: 200 }, BOTH, 7],
    ['the same in a run of the subset gate', { gpuMs: 10, cpuMs: 200, gated: true }, BOTH, 7],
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
    ['a CPU check over its time limit says nothing', { gpuMs: 500, cpuMs: 20_000 }, GPU, 0],
  ])('%s', (_name, computer, backend, cpuLanes) => {
    const run = setup(computer)
    expect(run.compute.backend).toBe(GPU)
    // The first pair ends after a long wait behind the others: no rate is taken from it.
    run.gpuPairs(1, 3000)
    expect(run.compute.backend).toBe(GPU)
    run.gpuPairs(600)
    expect(run.compute.backend).toBe(backend)
    expect(run.compute.lanes()).toEqual({ gpu: IN_FLIGHT - cpuLanes, cpu: cpuLanes })
    // Nothing is kept yet where the CPU is to be timed, nor of one that passed the time
    // limit; of a GPU that stays alone, the batch's rate.
    if (backend === GPU && computer.cpuMs < 10_000) {
      expect(keptRates().gpu).toBeCloseTo(1000 / computer.gpuMs, 6)
      expect(keptRates().cpu).toBeNull()
      expect(run.compute.summary()).not.toContain(REASONS.noProfile)
    } else expect(kept.profile).toBeNull()
  })

  it.each([
    // [name, the GPU's pairs in the second both were timed over, the CPU's, what stays]
    ['keeps a split that is faster', 200, 14, BOTH],
    ['drops a split that is not', 10, 14, GPU],
  ])('%s, by what all lanes did in the time', async (_name, gpu, cpu, backend) => {
    const run = setup({ gpuMs: 10, cpuMs: 200 })
    firstBatch(run, 10)
    // Only tried so far: a journal has no split to go on with.
    expect(run.compute.journal()).toEqual({})
    await cpuPairs(run, cpu, { ms: 2000, gpu })
    expect(run.compute.backend).toBe(backend)
    expect(run.compute.journal()).toEqual(backend === BOTH ? { split: { gpuShare: null } } : {})
    const both = { gpu: gpu / 2, cpu: cpu / 2 }
    expect(keptRates()).toMatchObject({ gpu: 100, cpu: both.cpu, both, workers: 8 })
    // The next run starts with that.
    expect(setup({ entry: keptRates() }).compute.backend).toBe(GPU)
  })

  it('goes to a CPU that is far faster, once it has timed it alone', async () => {
    const run = setup({ gpuMs: 500, cpuMs: 10 })
    firstBatch(run, 500)
    await cpuPairs(run, 14, { ms: 1000, gpu: 0.02 })
    expect(run.compute.backend).toBe(CPU)
    expect(run.compute.lanes()).toEqual({ gpu: 0, cpu: 8 })
    await cpuPairs(run, 40, { ms: 1000 })
    expect(run.compute.backend).toBe(CPU)
    expect(keptRates().cpu).toBe(40)
  })

  it('takes no rate from CPU pairs unlike those the GPU was timed on', async () => {
    // The batch's pairs compare ten times what the CPU's pairs at the list's other end do.
    const run = setup({ gpuMs: 10, cpuMs: 100, pairCost: 10 * PAIR })
    run.gpuPairs(101, 10, 10)
    expect(run.compute.backend).toBe(BOTH)
    await cpuPairs(run, 14, { ms: 2000, gpu: 2000 })
    expect(run.compute.backend).toBe(GPU)
    expect(kept.profile).toBeNull()
  })

  it('drops a CPU that ends no pair within the time limit, and keeps nothing of it', () => {
    const run = setup({ gpuMs: 10, cpuMs: 200 })
    firstBatch(run, 10)
    // Every lane takes a pair, and none ends.
    for (let i = 0; i < 7; i++) run.compute.route(CPU)
    run.gpuPairs(1100)
    expect(run.compute.backend).toBe(GPU)
    expect(kept.profile).toBeNull()
  })

  it('keeps no rate of a phase that the last pairs gave nothing to time', () => {
    const run = setup({ gpuMs: 10, cpuMs: 200 })
    firstBatch(run, 10)
    // The CPU takes no pair: the GPU ends the pass alone, past the limit.
    run.gpuPairs(1200)
    expect(kept.profile).toBeNull()
  })

  it('takes no rate from lanes that empty at the end of a pass', () => {
    const run = setup({ gpuMs: 10, cpuMs: 10_000 })
    run.gpuPairs(50)
    run.compute.pairDone(GPU, {}, 0)
    run.gpuPairs(50)
    expect(kept.profile).toBeNull()
    run.gpuPairs(60)
    expect(keptRates().gpu).toBe(100)
  })

  it('counts each processor and names the reason', async () => {
    const run = setup({ gpuMs: 10, cpuMs: 200 })
    firstBatch(run, 10)
    await cpuPairs(run, 14, { ms: 2000, gpu: 200 })
    // A pair of the GPU's lanes that the CPU had to match, and one that failed.
    run.compute.pairDone(GPU, { matchedOn: CPU })
    run.compute.pairDone(GPU, {})
    expect(run.compute.units()).toEqual({ gpu: 101, cpu: 15 })
    expect(run.compute.summary()).toContain('101 pairs on the GPU, 15 on the CPU; adapter test gpu, 8 workers')
    expect(run.compute.summary()).toContain(`(reason ${REASONS.splitFaster})`)
  })

  it('leaves the last pairs to a GPU that would do them before a CPU thread did one', () => {
    const run = setup({ gpuMs: 10, cpuMs: 200 })
    firstBatch(run, 10)
    // 20 GPU pairs a CPU pair.
    expect(run.compute.cpuTakes(21)).toBe(true)
    expect(run.compute.cpuTakes(20)).toBe(false)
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
    [
      'a continued run keeps its split',
      { resumed: { split: { gpuShare: null } }, entry: { gpu: 100, cpu: 1 } },
      GPU,
      BOTH,
    ],
    [
      'a continued run keeps its fixed share from its first pair',
      { resumed: { split: { gpuShare: 0.25 } }, entry: { gpu: 100, cpu: 1 } },
      BOTH,
      BOTH,
    ],
  ])('%s', (_name, computer, start, after) => {
    const before = computer.entry
    const { compute, gpuPairs } = setup({ gpuMs: 10, ...computer })
    expect(compute.backend).toBe(start)
    if (computer.resumed) expect(compute.journal()).toEqual(computer.resumed)
    if (start !== CPU) gpuPairs(150)
    expect(compute.backend).toBe(after)
    expect(kept.profile.rates.match.gpu).toBe(before.gpu)
  })

  it('takes kept rates to pairs of a like size, and measures again for pairs far larger', () => {
    const entry = { gpu: 100, cpu: 1, workers: 8, unitCost: { gpu: PAIR, cpu: PAIR } }
    const like = setup({ entry, pairCost: 1.5 * PAIR })
    like.gpuPairs(150, 10)
    expect(keptRates().gpu).toBe(100)
    const far = setup({ entry, pairCost: 4 * PAIR, gpuMs: 10 })
    // Every GPU pair of this run does as many comparisons as its size says.
    far.gpuPairs(101, 10, 4)
    expect(keptRates()).toMatchObject({ gpu: 100, unitCost: { gpu: 4 * PAIR } })
  })

  it.each([
    // [name, the kept rates, the stopped run's journal, the one processor]
    ['nothing kept', undefined, null, GPU],
    ['a split would be faster', { gpu: 100, cpu: 50 }, null, GPU],
    ['the CPU is faster', { gpu: 1, cpu: 100 }, null, CPU],
    ['the stopped run was on the GPU', { gpu: 1, cpu: 100 }, { processor: GPU }, GPU],
    ['the stopped run was on the CPU', { gpu: 100, cpu: 1 }, { processor: CPU }, CPU],
  ])('stays on one processor where the two can differ: %s', (_name, entry, resumed, backend) => {
    const { compute, gpuPairs } = setup({ entry, resumed, equalResults: false, gpuMs: 500, cpuMs: 10 })
    const before = kept.profile
    expect(compute.backend).toBe(backend)
    if (backend === GPU) gpuPairs(200)
    expect(compute.backend).toBe(backend)
    expect(compute.journal()).toEqual({ processor: backend })
    expect(kept.profile).toBe(before)
  })

  it('journals the processor of floats also after it is lost, and keeps it for what is left', () => {
    const lost = setup({ equalResults: false })
    lost.gpu.lost = true
    expect(lost.compute.lanes()).toEqual({ gpu: 0, cpu: 8 })
    expect(lost.compute.journal()).toEqual({ processor: GPU })
    // What is left may be stored bytes alone: the run is still one of floats.
    for (const processor of [GPU, CPU]) {
      const { compute } = setup({ resumed: { processor }, entry: { gpu: 100, cpu: 50 } })
      expect(compute.backend).toBe(processor)
      expect(compute.journal()).toEqual({ processor })
    }
  })

  it('matches a pass of floats on the GPU alone, in a run that is split', () => {
    const { compute, gpuPairs } = setup({ gpuMs: 10, entry: { gpu: 100, cpu: 50 } })
    gpuPairs(150)
    expect(compute.backend).toBe(BOTH)
    compute.startPass({ equalResults: false, like: true })
    expect(compute.lanes()).toEqual({ gpu: IN_FLIGHT, cpu: 0 })
    compute.startPass({ equalResults: true, like: true })
    expect(compute.lanes()).toEqual({ gpu: IN_FLIGHT - 7, cpu: 7 })
  })

  it('measures again after a run of the other kind, gated or in full, and keeps the rates of both', () => {
    // The GPU does a gate's samples five times slower, by what they compare.
    const gated = setup({ gated: true, gpuMs: 10, cpuMs: 9000 })
    gated.gpuPairs(150, 10, 0.2)
    expect(keptRates().gpu).toBeCloseTo(20)
    const full = setup({ gpuMs: 10, cpuMs: 9000 })
    full.gpuPairs(150)
    expect(keptRates().gpu).toBeCloseTo(100)
    expect(keptRates().others.map((e) => e.gpu)).toEqual([expect.closeTo(20)])
    // The repair passes of a gated run match in full: its timing has ended with its pairs.
    const last = setup({ gated: true, gpuMs: 10, cpuMs: 9000, pairCost: 10 * PAIR })
    last.compute.startPass({ equalResults: true, like: false })
    last.gpuPairs(150)
    expect(keptRates().gpu).toBeCloseTo(100)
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
