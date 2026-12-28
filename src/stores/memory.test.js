import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  budgetWithin,
  freeMemory,
  holdMemory,
  ledger,
  openStep,
  pageHeld,
  registerHolder,
  releaseMemory,
  reserveFor,
  setMemoryRuntime,
  stepSettings,
  withMemoryStep,
} from './memory.js'
import { workerNotices, workerPool } from '../workers/noticeBus.js'
import { useLog } from '../composables/useLog.js'
import { toasts } from '../composables/useToasts.js'
import { msg } from '../core/i18n/msg.js'
import { setTuningOverride } from './tuningOverrides.js'

const GiB = 1024 ** 3
const budget = { memBudgetBytes: 10 * GiB, ramBudgetBytes: 10 * GiB, memCapacityBytes: 10 * GiB }

beforeEach(() => {
  registerHolder('test', () => ({ bytes: 0 }))
  toasts.value.splice(0)
})

describe('a step’s memory', () => {
  it('is reserved while it runs, and released when it fails', async () => {
    const before = ledger.used()
    await expect(
      withMemoryStep('dem', budget, {}, async (step) => {
        expect(ledger.used()).toBe(before + step.ramBytes)
        step.reserve(GiB)
        expect(ledger.used()).toBe(before + GiB)
        for (const bytes of [GiB / 2, 3 * GiB, GiB]) workerNotices.wasm(() => bytes)
        throw step.refusal(8 * GiB, 'dem')
      }),
    ).rejects.toThrow('DEM did not start: it needs about 8.0 GB of memory and 4.0 GB is available')
    expect(ledger.used()).toBe(before)
    expect(toasts.value.at(-1).kind).toBe('error')
    const lines = useLog().entries.value.map((e) => e.message)
    expect(lines.at(-1)).toBe(
      'Memory: DEM reserved 1.0 GB of the 4.0 GB it may use; the browser gives no measured peak for the tab, ' +
        "the workers' WebAssembly memories alone took 3.0 GB",
    )
  })

  it('leaves out what the open project holds, and a step inside it keeps its allowance', () => {
    registerHolder('test', () => ({ bytes: 7 * GiB, pool: GiB }))
    expect(pageHeld()).toMatchObject({ bytes: 7 * GiB })
    const outer = openStep('match', budget)
    expect(outer.ramBytes).toBe(2 * GiB)
    const inner = openStep('detect', { detector: 'sift', ...budgetWithin(outer.settings) })
    expect(inner.ramBytes).toBe(2 * GiB)
    inner.release()
    outer.release()
  })

  it('reaches all that is free where the step takes it for its result', () => {
    registerHolder('test', () => ({ bytes: 2 * GiB }))
    pageHeld()
    const before = ledger.used()
    const step = openStep('mesh', budget, { takesFree: true })
    // What it works with stays the share of the budget: the rest is for a better result only.
    expect([step.ramBytes, step.freeBytes]).toEqual([4 * GiB, 7 * GiB])
    expect([step.reserve(6 * GiB), step.reserve(7.5 * GiB)]).toEqual([true, false])
    expect(ledger.used() - before).toBe(6 * GiB)
    step.release()
    expect(useLog().entries.value.at(-1).message).toContain('Mesh reserved 6.0 GB of the 7.0 GB it may use')
  })

  it('takes the automatic total for such a step under a budget that is one step’s working memory', () => {
    setMemoryRuntime(() => ({}), { automaticBytes: 16 * GiB })
    registerHolder('test', () => ({ bytes: 3 * GiB }))
    const unmarked = { memBudgetBytes: 2 * GiB, ramBudgetBytes: 2 * GiB }
    const step = openStep('mesh', unmarked, { heldWithin: true, takesFree: true })
    expect(step.ramBytes).toBe(1)
    expect([step.reserve(9 * GiB), step.reserve(12.5 * GiB)]).toEqual([true, false])
    step.release()
    setMemoryRuntime(() => ({}))
    expect(useLog().entries.value.at(-1).message).toContain('Mesh reserved 9.0 GB of the 12 GB it may use; ')
  })

  it('is raised to the peak of a step inside it, and to what a worker reports', () => {
    const outer = openStep('match', budget)
    const before = ledger.used() - outer.ramBytes
    outer.reserve(GiB)
    const inner = openStep('detect', budgetWithin(outer.settings))
    expect(inner.reserve(3 * GiB)).toBe(true)
    expect(ledger.used() - before).toBe(3 * GiB)
    inner.release()
    // A worker's plan, for the running step of that name.
    workerNotices.reserve({ step: 'match', bytes: 3.5 * GiB })
    expect(ledger.used() - before).toBe(3.5 * GiB)
    // Past the allowance: said, and nothing reserved. No such step: nothing to hold it to.
    expect(reserveFor({ step: 'match', bytes: 5 * GiB })).toBe(false)
    expect(reserveFor({ step: 'dem', bytes: 5 * GiB })).toBe(true)
    // A smaller part of the run later does not lower the peak.
    outer.reserve(2 * GiB)
    expect(ledger.used() - before).toBe(3.5 * GiB)
    workerNotices.wasm(() => GiB)
    outer.release()
    expect(ledger.used()).toBe(before)
    // 1 GB of WebAssembly memory is not the most of 3.5: no figure rather than a low one.
    expect(useLog().entries.value.at(-1).message).toMatch(
      /Match Features reserved 3\.5 GB of the 4\.0 GB it may use; the browser gives no measured peak for the tab$/,
    )
  })

  it('does not shrink for work in the background, which takes what a step leaves', () => {
    setMemoryRuntime(() => budget)
    holdMemory('octree', { bytes: 9 * GiB }, { yields: true })
    const step = openStep('dense', budget)
    expect(step.ramBytes).toBe(4 * GiB)
    expect(freeMemory()).toBe(0)
    registerHolder('test', () => ({ bytes: 4 * GiB }))
    expect(freeMemory('octree')).toBe(GiB) // 10 less the tab's own 1, the project's 4 and the step's 4
    step.reserve(2 * GiB)
    expect(freeMemory('octree')).toBe(3 * GiB)
    step.release()
    expect(freeMemory('octree')).toBe(4 * GiB)
    releaseMemory('octree')
    setMemoryRuntime(() => ({}))
  })

  it('says a reduced result before the step goes on', () => {
    const step = openStep('dense', budget, { source: 'Dense' })
    step.reduced(msg('memory.change.fusionStep', { step: 2 }), 5 * GiB)
    expect(useLog().entries.value.at(-1)).toMatchObject({
      level: 'warn',
      message:
        'Dense Cloud: The dense cloud reads one pixel in 2 along each side of the depth maps, so that the step ' +
        'fits in memory: 5.0 GB needed, 4.0 GB available.',
    })
    expect(toasts.value.at(-1).kind).toBe('info')
    const keys = ['vram', 'buffer', 'binding', undefined].map((limit) => {
      step.reduced(msg('memory.change.depthTiles'), 2, 1, limit)
      return toasts.value.at(-1).detail.key
    })
    expect(keys).toEqual(['memory.reducedVram', 'memory.reducedBuffer', 'memory.reducedBuffer', 'memory.reduced'])
    step.release()
  })
})

describe('GPU memory where the GPU shares the computer’s', () => {
  it('comes off the steps that hold a device, once for a step inside another', () => {
    setTuningOverride('memory', ['sharedGpuBytes'], GiB)
    // Room beside a step's 4 GB for the GPU memory: neither step gets less.
    const roomy = openStep('mesh', budget)
    const baked = openStep('texture', budgetWithin(roomy.settings), { gpu: true })
    expect([roomy.ramBytes, baked.ramBytes]).toEqual([4 * GiB, 4 * GiB])
    const used = ledger.used()
    baked.reserve(4 * GiB)
    expect(ledger.used()).toBe(used + GiB)
    for (const step of [baked, roomy]) step.release()
    registerHolder('test', () => ({ bytes: 5 * GiB, pool: 0 }))
    const cpu = openStep('mesh', budget)
    const texture = openStep('texture', budgetWithin(cpu.settings), { gpu: true })
    expect([cpu.ramBytes, texture.ramBytes]).toEqual([4 * GiB, 3 * GiB])
    const match = openStep('match', budgetWithin(texture.settings), { gpu: true })
    expect(match.ramBytes).toBe(3 * GiB)
    for (const step of [match, texture, cpu]) step.release()
    setTuningOverride('memory', ['sharedGpuBytes'], undefined)
  })

  it('counts what a step plans on the GPU, also inside another step, until the outer one ends', () => {
    setTuningOverride('memory', ['sharedGpuBytes'], GiB)
    pageHeld()
    const before = ledger.used()
    const outer = openStep('mesh', budget)
    outer.reserve(GiB)
    const inner = openStep('texture', budgetWithin(outer.settings), { gpu: true })
    // What the step's own memory leaves of all that is free: 10 GB less the tab's 1.
    expect(inner.gpuRoom(2 * GiB)).toBe(7 * GiB)
    inner.reserve(GiB)
    expect(inner.gpuRoom()).toBe(8 * GiB)
    expect(ledger.used() - before).toBe(2 * GiB) // the fixed figure, until the plan is known
    reserveFor({ step: 'texture', vramBytes: 3 * GiB })
    expect(ledger.used() - before).toBe(4 * GiB)
    inner.release()
    expect(ledger.used() - before).toBe(4 * GiB)
    outer.release()
    expect(ledger.used()).toBe(before)
    setTuningOverride('memory', ['sharedGpuBytes'], undefined)
    // A card's own memory is not the computer's.
    const step = openStep('texture', budget, { gpu: true })
    step.reserve(GiB)
    expect(step.gpuRoom()).toBeNull()
    reserveFor({ step: 'texture', vramBytes: 3 * GiB })
    expect(ledger.used() - before).toBe(GiB)
    step.release()
  })
})

describe('the WebAssembly memory of the workers', () => {
  const tab = (gb) => ({ memBudgetBytes: gb * GiB, ramBudgetBytes: gb * GiB, memCapacityBytes: gb * GiB })
  const unmarked = (gb) => ({ memBudgetBytes: gb * GiB, ramBudgetBytes: gb * GiB })
  let client,
    made = []
  beforeAll(async () => {
    vi.stubGlobal(
      'Worker',
      class {
        sent = []
        dead = false
        constructor() {
          made.push(this)
        }
        postMessage(m) {
          this.sent.push(m)
        }
        terminate() {
          this.dead = true
        }
      },
    )
    client = await import('../workers/computeClient.js')
  })
  beforeEach(() => {
    client.terminateAll()
    made = []
  })
  afterEach(() => client.terminateAll())

  const start = (worker, options = {}) => client.buildLod({}, { worker, ...options }).catch(() => {})
  const answer = (w, gb) => w.onmessage({ data: { id: w.sent.at(-1).id, ok: true, wasmBytes: gb * GiB } })
  // The pool after a step whose heaps took `gb` in all; `busy`: every worker has a new job.
  function poolHolding(gb, { busy = false } = {}) {
    for (let i = 0; i < client.POOL_SIZE; i++) start(i)
    const pool = made.slice()
    for (const w of pool) answer(w, gb / pool.length)
    if (busy) pool.forEach((_, i) => start(i))
    return pool
  }
  const counted = () => (pageHeld(), ledger.get('workers').bytes / GiB)

  it.each([
    // the budget, GB in the heaps, GB of the project → ended?, GB for the step, GB counted
    ['a 5 GB tab with room for them', tab(5), 1, 0.5, false, false, 2, 1],
    ['a 5 GB tab without', tab(5), 2, 0.5, false, true, 2, 0],
    ['a 5 GB tab whose project fills it', tab(5), 1, 3.5, false, true, 0.5, 0],
    ['a 5 GB tab, every worker with a job', tab(5), 2, 0.5, true, false, 2, 0],
    ['a 24 GB tab with room for them', tab(24), 6, 1, false, false, 16, 6],
    ['a 24 GB tab without', tab(24), 8, 1, false, true, 16, 0],
    ['a 24 GB tab, every worker with a job', tab(24), 8, 1, true, false, 16, 0],
    ['an unmarked 2 GB for a step', unmarked(2), 3, 1, false, false, 2, 3],
    ['an unmarked 16 GB for a step', unmarked(16), 11, 3, false, false, 16, 11],
  ])('%s', (_, settings, gb, project, busy, ended, ram, left) => {
    registerHolder('test', () => ({ bytes: project * GiB }))
    const pool = poolHolding(gb, { busy })
    // A dialog's estimate is what the step gets.
    expect(stepSettings(settings).ramBudgetBytes).toBeCloseTo(ram * GiB, -1)
    expect(pool.some((w) => w.dead)).toBe(false)
    const lines = useLog().entries.value.length
    const step = openStep('match', settings)
    expect(step.ramBytes).toBeCloseTo(ram * GiB, -1)
    expect(pool.map((w) => w.dead)).toEqual(pool.map(() => ended))
    expect(counted()).toBeCloseTo(left)
    const said = useLog().entries.value.slice(lines)
    expect(said.map((e) => e.level)).toEqual(busy ? [] : ['debug'])
    if (!busy) expect(said[0].message).toMatch(ended ? /; ended, as Match Features would have / : /; kept, as /)
    step.release()
  })

  it('is named after a step with the workers that ended in it, and not those of before', () => {
    const run = (slot) => (start(slot), made.findLast((w) => w.sent.length && !w.dead))
    const step = (most) => {
      const open = openStep('dense', tab(24))
      open.reserve(most * GiB)
      return () => (
        open.release(),
        useLog()
          .entries.value.at(-1)
          .message.match(/alone took (.*)$/)?.[1]
      )
    }
    // A worker that ended before the step is not its own.
    answer(run(0), 4)
    client.endIdleWorkers()
    const took = step(3)
    const first = run(1)
    const second = run(2)
    answer(first, 2)
    client.endIdleWorkers()
    expect([first.dead, second.dead]).toEqual([true, false])
    answer(second, 1.5)
    // The next worker in a slot takes the place of the one that ended there.
    answer(run(1), 1)
    // The ledger counts only the workers there are.
    expect(workerPool.heaps(0).used / GiB).toBeCloseTo(2.5)
    expect(took()).toBe('3.5 GB')

    const tookNext = step(1)
    client.releaseIdleWorkers()
    answer(run(3), 1)
    expect(tookNext()).toBe('1.0 GB')
  })

  it('is ended for a step that takes all that is free, though its working memory has room beside it', () => {
    const pool = poolHolding(6)
    const step = openStep('mesh', tab(24), { takesFree: true })
    expect(step.freeBytes).toBeCloseTo(23 * GiB, -1)
    expect(pool.every((w) => w.dead)).toBe(true)
    step.release()
  })

  it('is the step’s own from the first job a worker takes in it, and counts beside it only past the plan', () => {
    if (client.POOL_SIZE === 1) return
    const each = 6 / client.POOL_SIZE
    const pool = poolHolding(6)
    const step = openStep('match', tab(24))
    step.reserve(3 * GiB)
    expect(counted()).toBeCloseTo(6)
    start(0)
    expect(counted()).toBeCloseTo(6 - each)
    answer(pool[0], each)
    expect(counted()).toBeCloseTo(6 - each)
    // It grew past the 3 GB of the plan.
    start(0)
    answer(pool[0], 4)
    expect(counted()).toBeCloseTo(6 - each + 1)
    // Work in the background is not the step's, and its worker can be ended after it.
    start(1, { background: true })
    answer(pool[1], each)
    expect(counted()).toBeCloseTo(6 - each + 1)
    // Another step opens beside it: the first one's worker may hold its state.
    const second = openStep('detect', tab(10))
    expect(second.ramBytes).toBe(4 * GiB)
    expect(pool.map((w) => w.dead)).toEqual(pool.map((_, i) => i !== 0))
    second.release()
    expect(counted()).toBeCloseTo(1)
    // No step runs: what is left is an idle worker's.
    step.release()
    expect(counted()).toBeCloseTo(4)
  })

  it('makes room for a step inside another, without the workers that the outer one used', () => {
    if (client.POOL_SIZE === 1) return
    setTuningOverride('memory', ['sharedGpuBytes'], GiB)
    // 5 GB less the tab's 1, the step's 2 and the heaps' 2: nothing for the GPU beside them.
    const pool = poolHolding(2)
    const outer = openStep('mesh', tab(5))
    expect(outer.ramBytes).toBe(2 * GiB)
    start(0)
    answer(pool[0], 2 / client.POOL_SIZE)
    const inner = openStep('texture', budgetWithin(outer.settings), { gpu: true })
    expect(pool.map((w) => w.dead)).toEqual(pool.map((_, i) => i !== 0))
    expect(inner.ramBytes).toBe(2 * GiB)
    for (const step of [inner, outer]) step.release()
    setTuningOverride('memory', ['sharedGpuBytes'], undefined)
  })
})
