import { describe, it, expect, vi, beforeEach } from 'vitest'

// The two solver builds, each a mesher that traps with the panic message set for it
// (undefined: it solves).
const solvers = vi.hoisted(() => {
  const build = (bits) => {
    const state = { panic: undefined, calls: 0 }
    const api = {
      default: async () => {},
      last_panic: () => state.panic ?? '',
      PoissonMesher: {
        build: () => {
          state.calls++
          if (state.panic !== undefined) throw new WebAssembly.RuntimeError('unreachable')
          // A mesh whose vertex count names the build.
          const finish = () => new Uint8Array(new Uint32Array([bits, 0, ...new Array(3 * bits).fill(0)]).buffer)
          return { num_layers: () => 0, finish, stats: () => null, free: () => {} }
        },
      },
    }
    return { state, api }
  }
  return { b32: build(32), b64: build(64), memory64: true }
})

vi.mock('../../wasm/mesh/mesh.js', () => solvers.b32.api)
vi.mock('../../wasm/mesh-64/mesh.js', () => solvers.b64.api)
vi.mock('../../core/bigArray.js', () => ({ bigArrayCaps: () => ({ memory64: solvers.memory64 }) }))
// One heap of the octree each test counts: what matters here is which build it picks.
const load = vi.hoisted(() => ({ nodes: 1e5, entries: 1e7 }))
vi.mock('../../core/products/meshMemory.js', async (real) => ({ ...(await real()), octreeLoad: () => load }))

const { makeMeshOps } = await import('./mesh.js')
const { lowerQualityNeed } = await import('../../core/products/meshQuality.js')

const GiB = 2 ** 30
const task = () => ({
  whole: true,
  input: { pos: new Float32Array(3), nrm: new Float32Array(3), wgt: new Float32Array(1) },
  solveArgs: { depth: 10 },
})
const solve = async (roomBytes) => {
  const { result } = await makeMeshOps().meshTile([{ task: task(), roomBytes }], { emit: () => {} })
  return result.solved.nVerts
}

beforeEach(() => {
  for (const s of [solvers.b32.state, solvers.b64.state]) Object.assign(s, { panic: undefined, calls: 0 })
  solvers.memory64 = true
  Object.assign(load, { nodes: 1e5, entries: 1e7 })
})

describe('the solver of a mesh', () => {
  it.each([
    ['the 32-bit one for a small octree', { nodes: 390_638, entries: 40_165_508 }, 32],
    // More than 2^27 entries: an array of the 32-bit build stops there.
    ['the 64-bit one for a large matrix', { nodes: 1_607_646, entries: 162_822_862 }, 64],
    ['the 64-bit one for a heap near 4 GB', { nodes: 1_237_734, entries: 125_533_276 }, 64],
  ])('is %s, in one solve', async (_name, octree, bits) => {
    Object.assign(load, octree)
    expect(await solve()).toBe(bits)
    expect(solvers.b32.state.calls + solvers.b64.state.calls).toBe(1)
  })
})

describe('a 32-bit mesh solver that runs out of memory', () => {
  it.each([
    ['aborts without a message', ''],
    ['panics with capacity overflow', 'panicked at raw_vec.rs:28:5:\ncapacity overflow'],
  ])('solves again on the 64-bit one when it %s', async (_name, panic) => {
    solvers.b32.state.panic = panic
    expect(await solve()).toBe(64)
  })

  it('does not repeat another panic on the 64-bit one', async () => {
    solvers.b32.state.panic = 'index out of bounds'
    await expect(solve()).rejects.toThrow('index out of bounds')
    expect(solvers.b64.state.calls).toBe(0)
  })

  it.each([
    ['without Memory64', false, undefined],
    ['where the step has no memory for the 64-bit one', true, 2 * GiB],
  ])('asks for a lower depth %s', async (_name, memory64, roomBytes) => {
    solvers.memory64 = memory64
    solvers.b32.state.panic = 'capacity overflow'
    const err = await solve(roomBytes).catch((e) => e)
    // Still the trap, so the pool replaces the worker.
    expect(err).toBeInstanceOf(WebAssembly.RuntimeError)
    const need = lowerQualityNeed(err)
    expect(need.depth).toBe(10)
    expect(need.needBytes).toBeGreaterThan(need.availableBytes)
    expect(solvers.b64.state.calls).toBe(0)
  })
})
