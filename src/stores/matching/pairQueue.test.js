import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { drainPairs } from './pairQueue.js'
import { CPU, GPU, onGpuUnit } from '../../core/computeDecision.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

// Drain `count` pairs with a pair taking `ms[side]`. → who took which, in the order the
// pairs were taken. `after(taken)` is called as each pair starts.
async function drain(count, { ms = { [GPU]: 10, [CPU]: 100 }, after, ended, fail, ...options }) {
  const taken = []
  const done = drainPairs(
    count,
    async (i, side) => {
      taken.push([side, i])
      after?.(taken)
      await new Promise((r) => setTimeout(r, ms[side]))
      ended?.()
      if (fail?.(i, side)) throw new Error(`pair ${i} failed`)
    },
    options,
  )
  const result = done.then(
    () => null,
    (e) => e,
  )
  await vi.runAllTimersAsync()
  return { taken, error: await result }
}

const of = (taken, side) => taken.filter(([s]) => s === side).map(([, i]) => i)
const all = (taken) => taken.map(([, i]) => i).sort((a, b) => a - b)
const upTo = (n) => Array.from({ length: n }, (_, i) => i)

describe('drainPairs', () => {
  it('gives a fast and a slow processor each pair once: the GPU from the front, the CPU from the back', async () => {
    const { taken } = await drain(30, { lanes: () => ({ gpu: 2, cpu: 1 }) })
    expect(all(taken)).toEqual(upTo(30))
    const gpu = of(taken, GPU),
      cpu = of(taken, CPU)
    expect(gpu).toEqual(upTo(gpu.length))
    expect(cpu).toEqual([29, 28, 27].slice(0, cpu.length))
    expect(cpu.length).toBeGreaterThan(0)
    expect(gpu.length).toBeGreaterThan(cpu.length * 5)
  })

  it('leaves the last pairs to the GPU when the CPU says so', async () => {
    const { taken } = await drain(30, { lanes: () => ({ gpu: 1, cpu: 1 }), cpuTakes: (left) => left > 20 })
    expect(all(taken)).toEqual(upTo(30))
    expect(of(taken, CPU)).toEqual([29])
  })

  it('takes a change of the lanes in the middle of the pass, the pairs then from the front', async () => {
    let lanes = { gpu: 2, cpu: 0 }
    const { taken } = await drain(10, {
      lanes: () => lanes,
      after: (t) => {
        if (t.length === 4) lanes = { gpu: 0, cpu: 3 }
      },
    })
    expect(of(taken, GPU)).toEqual([0, 1, 2, 3])
    expect(of(taken, CPU)).toEqual([4, 5, 6, 7, 8, 9])
  })

  it.each([
    [0.5, 12],
    [0.25, 12],
  ])('keeps a fixed share of %f whatever the speeds', async (share, count) => {
    const { taken } = await drain(count, { lanes: () => ({ gpu: 2, cpu: 2 }), gpuShare: () => share })
    expect(of(taken, GPU)).toEqual(upTo(count).filter((i) => onGpuUnit(i, share)))
    expect(of(taken, CPU)).toEqual(upTo(count).filter((i) => !onGpuUnit(i, share)))
  })

  it('splits the rest of a list as the whole list was split', async () => {
    const rest = [3, 4, 6, 7, 9]
    const { taken } = await drain(5, {
      lanes: () => ({ gpu: 1, cpu: 1 }),
      gpuShare: () => 0.5,
      unitOf: (i) => rest[i],
    })
    expect(of(taken, GPU).map((i) => rest[i])).toEqual(rest.filter((i) => onGpuUnit(i, 0.5)))
  })

  it.each([
    ['to the CPU', { gpu: 0, cpu: 4 }],
    ['to both', { gpu: 2, cpu: 2 }],
  ])('has no more pairs in flight than the run may hold when the pairs go %s', async (_name, after) => {
    let lanes = { gpu: 4, cpu: 0 }
    let running = 0,
      most = 0
    const { taken } = await drain(40, {
      inFlight: 4,
      lanes: () => lanes,
      after: (t) => {
        most = Math.max(most, ++running)
        if (t.length === 6) lanes = after
      },
      ended: () => running--,
    })
    expect(all(taken)).toEqual(upTo(40))
    expect(of(taken, CPU).length).toBeGreaterThan(0)
    expect(most).toBe(4)
  })

  it("gives the CPU the GPU's pairs of a fixed split once the GPU has no lane left", async () => {
    let lanes = { gpu: 1, cpu: 1 }
    const { taken } = await drain(12, {
      lanes: () => lanes,
      gpuShare: () => 0.5,
      after: (t) => {
        if (of(t, GPU).length === 2) lanes = { gpu: 0, cpu: 2 }
      },
    })
    expect(all(taken)).toEqual(upTo(12))
    expect(of(taken, GPU)).toHaveLength(2)
  })

  it('takes no pair after one failed, and rejects when those in flight have ended', async () => {
    const { taken, error } = await drain(100, { lanes: () => ({ gpu: 2, cpu: 1 }), fail: (i) => i === 3 })
    expect(error?.message).toBe('pair 3 failed')
    expect(taken.length).toBeLessThanOrEqual(7)
  })

  it('takes no pair after a cancel', async () => {
    let cancelled = false
    const { taken, error } = await drain(100, {
      lanes: () => ({ gpu: 2, cpu: 1 }),
      cancelled: () => cancelled,
      after: (t) => {
        if (t.length === 5) cancelled = true
      },
    })
    expect(error).toBeNull()
    expect(taken).toHaveLength(5)
  })

  it('resolves at once with no pairs', async () => {
    const { taken } = await drain(0, { lanes: () => ({ gpu: 2, cpu: 1 }) })
    expect(taken).toEqual([])
  })
})
