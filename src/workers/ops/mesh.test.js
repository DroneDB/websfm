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
          // A mesh whose vertex count names the build; a tile's is empty (its ninth argument
          // names its borders).
          const finish = (...args) => {
            const n = args[8]?.length ? 0 : bits
            return new Uint8Array(new Uint32Array([n, 0, ...new Array(3 * n).fill(0)]).buffer)
          }
          return { num_layers: () => 0, finish, stats: () => null, free: () => {} }
        },
      },
    }
    // A tile's is built the same way.
    api.PoissonMesher.build_on_grid = api.PoissonMesher.build
    // The join of the tiles, which this build takes unless a solve stopped it.
    const joins = (bytes) => () => {
      if (state.panic !== undefined) throw new WebAssembly.RuntimeError('unreachable')
      state.joins = (state.joins ?? 0) + 1
      return new Uint8Array(bytes)
    }
    api.march_cells = joins(8)
    api.fill_holes = joins(4)
    return { state, api }
  }
  return { b32: build(32), b64: build(64), memory64: true }
})

// The threaded build's solve: a mesh of 7 vertices, or the failure set for it.
const threaded = vi.hoisted(() => ({ count: 0, failure: null, standing: false, calls: 0 }))
vi.mock('./meshThreads.js', () => ({
  THREADS_BYTES: 2 ** 28,
  threadCount: () => threaded.count,
  solveOnThreads: async () => {
    threaded.calls++
    if (threaded.failure)
      throw Object.assign(new Error(threaded.failure), { heapBytes: 500, standing: threaded.standing })
    const bytes = new Uint8Array(new Uint32Array([7, 0, ...new Array(21).fill(0)]).buffer)
    return { bytes, stats: null, heapBytes: 1000 }
  },
}))
vi.mock('../../wasm/mesh/mesh.js', () => solvers.b32.api)
vi.mock('../../wasm/mesh-64/mesh.js', () => solvers.b64.api)
vi.mock('../../core/bigArray.js', async (real) => ({
  ...(await real()),
  bigArrayCaps: () => ({ memory64: solvers.memory64 }),
}))
// One heap of the octree each test counts: what matters here is which build it picks.
const octree = vi.hoisted(() => (samples, nodes, entries, above) => {
  const level = ([n, e]) => ({ nodes: n, entries: e, places: 1.7 * n, ids: 0, crowd: 200 })
  return { samples, nodes, entries, levels: [level([nodes, entries]), level(above)] }
})
// Aerial and object scenes at the Low and Medium quality, and one past what one array of the
// 32-bit build holds.
const SMALL = octree(75_618, 390_638, 40_165_508, [120_000, 12_500_000])
const MEDIUM = octree(266_877, 1_607_646, 162_822_862, [480_573, 51_508_711])
const LARGE = octree(644_398, 4_290_873, 460_118_607, [945_180, 111_457_816])
const load = vi.hoisted(() => ({}))
const octreeLoad = vi.hoisted(() => vi.fn(() => load))
vi.mock('../../core/products/meshMemory.js', async (real) => ({ ...(await real()), octreeLoad }))

const { makeMeshOps } = await import('./mesh.js')
const { poissonHeapBytes } = await import('../../core/products/meshHeap.js')
const { HEAP32_BYTES } = await import('../../core/products/meshMemory.js')
const { THREADS_FAILED, solveMemoryNeed } = await import('../../core/products/meshQuality.js')

const GiB = 2 ** 30
const task = () => ({
  whole: true,
  input: { pos: new Float32Array(3), nrm: new Float32Array(3), wgt: new Float32Array(1) },
  solveArgs: { depth: 10, densityRatio: 0.1 },
})
// A small cloud, and settings that take it as it is.
const cloud = () => {
  const n = 60
  const pos = Float32Array.from({ length: 3 * n }, (_, i) => (i * 7919) % 13)
  return { count: n, pos, nrm: new Float32Array(3 * n).fill(1) }
}
const settings = { depth: 6, mergeCell: 1 }
const solve = async (more) => {
  const { result } = await makeMeshOps().meshTile([{ task: task(), ...more }], { emit: () => {} })
  return result.solved.nVerts
}

beforeEach(() => {
  for (const s of [solvers.b32.state, solvers.b64.state]) Object.assign(s, { panic: undefined, calls: 0 })
  solvers.memory64 = true
  Object.assign(threaded, { count: 0, failure: null, standing: false, calls: 0 })
  Object.assign(load, octree(2e4, 1e5, 1e7, [3e4, 3e6]))
})

describe('the threaded solver of a mesh', () => {
  // A tile of a tiled solve, as tileTask gives it.
  const tile = () => ({
    index: 0,
    input: task().input,
    grid: { origin: [0, 0, 0], leaf: 1 },
    tiling: { axes: [0, 1], tiles: [{ core: { a0: 0, a1: 1, b0: 0, b1: 1 } }] },
    solveArgs: task().solveArgs,
    medianSupport: 0,
  })

  it.each([
    ['solves the whole cloud where the page allows threads', {}, 7],
    ['does not where it allows none', { count: 0 }, 32],
    ['does not take a solve of the 64-bit build', { size: LARGE }, 64],
    ['does not where the threads have no room beside the heap', { room: 0 }, 32],
    ['does not take a solve sent again to the 64-bit build', { more: { bits: 64 } }, 64],
  ])('%s', async (_name, { count = 4, size = SMALL, room, more }, vertices) => {
    threaded.count = count
    Object.assign(load, size)
    const roomBytes = room === undefined ? Infinity : poissonHeapBytes(size, 32) + room
    expect(await solve({ roomBytes, ...more })).toBe(vertices)
    expect(threaded.calls).toBe(vertices === 7 ? 1 : 0)
  })

  // Which tile may take them is the store's to say: one with no other beside it.
  it.each([
    ['solves a tile alone on them', true, [1, 0]],
    ['does not solve a tile beside others on them', false, [0, 1]],
  ])('%s', async (_name, threads, calls) => {
    threaded.count = 4
    Object.assign(load, SMALL)
    await makeMeshOps().meshTile([{ task: tile(), threads }], { emit: () => {} })
    expect([threaded.calls, solvers.b32.state.calls]).toEqual(calls)
  })

  it('gives a solve it failed back, to be sent again without it, and says so', async () => {
    Object.assign(threaded, { count: 4, failure: 'a thread of it stopped: unreachable' })
    Object.assign(load, SMALL)
    const lines = [],
      heaps = []
    const context = { emit: (ev, [line]) => ev === 'log' && lines.push(line), heapElsewhere: (n) => heaps.push(n) }
    const err = await makeMeshOps()
      .meshTile([{ task: task() }], context)
      .catch((e) => e)
    expect(err.code).toBe(THREADS_FAILED)
    expect(lines.join('\n')).toContain('a thread of it stopped')
    expect([solvers.b32.state.calls, ...heaps]).toEqual([0, 500])
    expect(await solve({ threads: false })).toBe(32)
    expect(threaded.calls).toBe(1)
  })

  it('takes the whole cloud of the only worker too, and counts its heap', async () => {
    Object.assign(threaded, { count: 4 })
    const heapElsewhere = vi.fn()
    await makeMeshOps().meshify([{ dense: cloud(), settings }], { emit: () => {}, heapElsewhere })
    expect([threaded.calls, solvers.b32.state.calls]).toEqual([1, 0])
    expect(heapElsewhere).toHaveBeenCalledWith(1000)
  })

  it('goes on without threads in the only worker after they failed, but not beside their heap', async () => {
    Object.assign(threaded, { count: 4, failure: 'its threads did not start within 30 s' })
    const run = () => makeMeshOps().meshify([{ dense: cloud(), settings }], { emit: () => {} })
    await run()
    expect(solvers.b32.state.calls).toBe(1)
    threaded.standing = true
    await expect(run()).rejects.toThrow('did not start')
    expect(solvers.b32.state.calls).toBe(1)
  })
})

describe('the solver of a mesh', () => {
  it.each([
    ['the 32-bit one for a small octree', SMALL, 32],
    ['the 32-bit one for a matrix of 1.3 GB, which is made at its size', MEDIUM, 32],
    // 2^28 entries or more: one array of the 32-bit build does not hold them.
    ['the 64-bit one for a matrix past one array', LARGE, 64],
    ['the 64-bit one for a heap near 4 GB', octree(240_000, 1_850_000, 196_000_000, [460_000, 55_000_000]), 64],
  ])('is %s, in one solve', async (_name, size, bits) => {
    Object.assign(load, size)
    expect(await solve()).toBe(bits)
    expect(solvers.b32.state.calls + solvers.b64.state.calls).toBe(1)
  })

  it('is chosen from the octree the plan counted, not counted again, a second time too', async () => {
    Object.assign(load, octree(240_000, 1_850_000, 196_000_000, [460_000, 55_000_000]))
    const plan = await makeMeshOps().meshPrepare([{ runId: 'r', dense: cloud(), settings }], { emit: () => {} })
    const planned = structuredClone(plan.result.task)
    Object.assign(load, octree(2e4, 1e5, 1e7, [3e4, 3e6]))
    octreeLoad.mockClear()
    for (let i = 0; i < 2; i++) expect(await solve({ task: planned })).toBe(64)
    expect(octreeLoad).not.toHaveBeenCalled()
    // A task without it is counted where it is solved.
    expect(await solve()).toBe(32)
    expect(octreeLoad).toHaveBeenCalledTimes(1)
  })
})

describe('a mesh solve above the memory reserved for it', () => {
  it.each([
    [32, SMALL],
    [64, LARGE],
  ])('is not started, and says what the %i-bit solver needs', async (bits, size) => {
    Object.assign(load, size)
    const needBytes = poissonHeapBytes(size, bits)
    const err = await solve({ roomBytes: needBytes - 1 }).catch((e) => e)
    expect(solveMemoryNeed(err)).toEqual({ depth: 10, bits, needBytes })
    expect(solvers.b32.state.calls + solvers.b64.state.calls).toBe(0)
    expect(await solve({ roomBytes: needBytes })).toBe(bits)
  })
})

describe('a mesh solve of a surface that nothing trims', () => {
  const open = { ...task(), solveArgs: { depth: 10 } }
  beforeEach(() => {
    const levels = Array.from({ length: 11 }, (_, l) => ({ ...load.levels[Math.min(l, 1)] }))
    Object.assign(load, { levels })
  })

  it('goes to the 64-bit solver at once, though it may not fit, where it has all of its heap', async () => {
    expect(poissonHeapBytes(load, 64, { open: true })).toBeGreaterThan(16 * GiB)
    expect(await solve({ task: open, roomBytes: 16 * GiB })).toBe(64)
    expect(solvers.b32.state.calls).toBe(0)
    const err = await solve({ task: open, roomBytes: 15 * GiB }).catch((e) => e)
    expect(solveMemoryNeed(err)).toEqual({ depth: 10, bits: 64, needBytes: 16 * GiB })
  })

  it('names no solver for it once the 64-bit one stopped', async () => {
    solvers.b64.state.panic = ''
    const err = await solve({ task: open, roomBytes: 16 * GiB }).catch((e) => e)
    expect(solveMemoryNeed(err)).toEqual({ depth: 10, bits: 0, needBytes: 16 * GiB })
  })
})

describe('a 32-bit mesh solver that runs out of memory', () => {
  it.each([
    ['aborts without a message', ''],
    ['panics with capacity overflow', 'panicked at raw_vec.rs:28:5:\ncapacity overflow'],
  ])('asks for the memory of the 64-bit one when it %s, and starts nothing before', async (_name, panic) => {
    solvers.b32.state.panic = panic
    const err = await solve({ roomBytes: 12 * GiB }).catch((e) => e)
    // Still the trap, so the pool replaces the worker, and its heap goes.
    expect(err).toBeInstanceOf(WebAssembly.RuntimeError)
    const need = solveMemoryNeed(err)
    expect(need).toEqual({ depth: 10, bits: 64, needBytes: poissonHeapBytes(load, 64) })
    expect(solvers.b64.state.calls).toBe(0)
    expect(await solve({ roomBytes: need.needBytes, bits: need.bits })).toBe(64)
  })

  // One worker for the whole mesh: the stopped heap stays with it.
  it.each([
    ['goes on', 12, 1],
    ['stops', 4, 0],
  ])('%s in the only worker, the stopped heap counted, where a step has %d GiB', async (_name, gib, solves) => {
    solvers.b32.state.panic = ''
    const reserved = []
    const emit = (ev, [a]) => ev === 'reserve' && reserved.push(a.bytes)
    const run = makeMeshOps().meshify([{ dense: cloud(), settings: { ...settings, stepBytes: gib * GiB } }], { emit })
    const { result } = await run.catch((err) => ({ result: solveMemoryNeed(err) ?? err }))
    expect(solvers.b64.state.calls).toBe(solves)
    if (!solves) expect(result.bits).toBe(0)
    else expect(reserved.at(-1)).toBeGreaterThan(HEAP32_BYTES + poissonHeapBytes(load, 64))
  })

  // A mesh solved in tiles by the only worker.
  const tiledMesh = () => {
    // A rough plain of points: too large for one solve, each tile small enough for the 32-bit build.
    let seed = 1
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const pos = Float32Array.from({ length: 3 * 4000 }, (_, i) => random() * (i % 3 === 2 ? 0.2 : 12))
    const dense = { count: 4000, pos, nrm: Float32Array.from(pos, (_, i) => (i % 3 === 2 ? 1 : 0)) }
    Object.assign(load, LARGE, { axes: [0, 1], loadIn: () => SMALL })
    // The plan counts the whole cloud; from the first tile on, each solve counts itself.
    const emit = (_, [line]) => typeof line === 'string' && line.includes('solving in') && Object.assign(load, SMALL)
    const tiles = { depth: 7, mergeCell: 0.001, stepBytes: 64 * GiB, tileMinCoreOverlaps: 1 }
    return makeMeshOps().meshify([{ dense, settings: tiles }], { emit })
  }

  it('joins the tiles on the 64-bit one in the only worker', async () => {
    solvers.b32.state.panic = ''
    await tiledMesh()
    expect(solvers.b64.state.calls).toBeGreaterThan(1)
    expect([solvers.b32.state.joins, solvers.b64.state.joins]).toEqual([undefined, 1])
  })

  it.each([
    ['an array JavaScript does not give', new RangeError('Array buffer allocation failed'), true],
    ['a fault of the join', new TypeError('cells is undefined'), false],
  ])('says %s in the join of the tiles', async (_name, thrown, short) => {
    const fill = solvers.b32.api.fill_holes
    solvers.b32.api.fill_holes = () => {
      throw thrown
    }
    const { result } = await tiledMesh().catch((err) => ({ result: err }))
    solvers.b32.api.fill_holes = fill
    expect(result).toBe(thrown)
    expect(!!solveMemoryNeed(result)).toBe(short)
  })

  it('does not repeat another panic on the 64-bit one', async () => {
    solvers.b32.state.panic = 'index out of bounds'
    await expect(solve()).rejects.toThrow('index out of bounds')
    expect(solvers.b64.state.calls).toBe(0)
  })

  it('names no other solver without Memory64', async () => {
    solvers.memory64 = false
    solvers.b32.state.panic = 'capacity overflow'
    expect(solveMemoryNeed(await solve().catch((e) => e))).toMatchObject({ depth: 10, bits: 0 })
  })
})
