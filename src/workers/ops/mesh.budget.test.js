import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeMeshOps } from './mesh.js'
import { HEAP32_BYTES } from '../../core/products/meshMemory.js'
import { render } from '../../core/i18n/index.js'

// What is planned before any solve: the solver never runs.
vi.mock('../../wasm/mesh/mesh.js', () => ({ default: async () => {} }))
vi.mock('../../wasm/mesh-64/mesh.js', () => ({ default: async () => {} }))
const caps = vi.hoisted(() => ({ memory64: true, threads: 0 }))
vi.mock('./meshThreads.js', () => ({ THREADS_BYTES: 2 ** 28, threadCount: () => caps.threads }))
vi.mock('../../core/bigArray.js', async (real) => ({ ...(await real()), bigArrayCaps: () => caps }))
beforeEach(() => Object.assign(caps, { memory64: true, threads: 0 }))

const GiB = 2 ** 30
const DEPTH = 9
// A rough ground of 512 × 512 cells: at depth 9 one solve takes about 8 GB, as that of a
// village from the air.
const SIDE = 512
const ground = (() => {
  const pos = new Float32Array(3 * SIDE * SIDE),
    nrm = new Float32Array(3 * SIDE * SIDE)
  for (let i = 0; i < SIDE * SIDE; i++) {
    const [x, y] = [i % SIDE, Math.floor(i / SIDE)]
    pos.set([x, y, 3 * Math.sin(x / 3) * Math.cos(y / 4)], 3 * i)
    nrm[3 * i + 2] = 1
  }
  return { count: SIDE * SIDE, pos, nrm }
})()

const prepare = async (settings, more = {}, ops = makeMeshOps()) => {
  const notices = [],
    tried = [] // the leaf of each plan made
  const emit = (ev, [a]) => {
    if (ev === 'notice') notices.push(a)
    if (ev === 'log' && a.includes('Poisson over')) tried.push(Number(/\(leaf ([^)]+)\)/.exec(a)[1]))
  }
  const input = {
    dense: ground,
    settings: { depth: DEPTH, mergeCell: 1, inputBytes: 0.25 * GiB, ...settings },
    runId: 'r',
    ...more,
  }
  const { result: plan, error } = await ops.meshPrepare([input], { emit }).catch((e) => ({ error: e }))
  const leaf = plan && (plan.share?.grid.leaf ?? plan.task.grid?.leaf ?? (SIDE - 1) / 2 ** plan.depth)
  return { plan, leaf, tried, error, notices, changes: notices.map((n) => n.change) }
}

describe('the memory plan of a mesh', () => {
  it('is one solve where the step holds it, with nothing said', async () => {
    const { plan, changes } = await prepare({ stepBytes: 16 * GiB })
    expect(plan.task.whole).toBe(true)
    expect(plan.heldBytes + plan.solveBytes).toBeLessThan(12.5 * GiB)
    expect(changes).toEqual([])
  })

  it.each([2, 4])('is tiles at the same depth in a step of %i GiB, said before the solve', async (gib) => {
    const { plan, changes } = await prepare({ stepBytes: gib * GiB })
    expect(plan.depth).toBe(DEPTH)
    expect(plan.heldBytes + plan.solveBytes).toBeLessThanOrEqual(gib * GiB)
    const n = plan.share.tiling.tiles.length
    expect(n).toBeGreaterThan(1)
    expect(changes).toMatchObject([{ key: 'memory.change.meshTiles', params: { n } }])
    expect(render(changes[0])).toContain(`${n} tiles`)
  })

  it('reserves what the threads take beside a solve of the 32-bit build, where the step has room', async () => {
    const step = { stepBytes: 16 * GiB, depth: DEPTH - 1 }
    const alone = (await prepare(step)).plan
    expect(alone.solveBytes).toBeLessThan(HEAP32_BYTES)
    caps.threads = 4
    expect((await prepare(step)).plan.solveBytes).toBe(alone.solveBytes + 2 ** 28)
    // A step that holds the solve and what follows it, and no more, keeps its plan.
    const tight = await prepare({ ...step, stepBytes: alone.heldBytes + alone.solveBytes + alone.finishBytes })
    expect(tight.plan).toMatchObject({ depth: DEPTH - 1, solveBytes: alone.solveBytes, task: { whole: true } })
    expect(tight.changes).toEqual([])
  })

  // Auto at one spacing a leaf is depth 9 here.
  it.each([
    ['fine where its tiles follow one another a few times', 8, {}, 'memory.change.meshTiles'],
    ['with larger leaves where they follow one another more often than that', 1, {}, 'memory.change.meshLeaf'],
    ['fine for a depth set by hand, whatever its tiles', 1, { depth: DEPTH }, 'memory.change.meshTiles'],
  ])('is solved %s', async (_name, maxSolveTurns, more, said) => {
    const auto = { depth: 0, leafSpacings: 1, maxTriangles: 100_000, maxSolveTurns }
    const { leaf, tried, changes } = await prepare({ stepBytes: 2 * GiB, ...auto, ...more })
    expect(changes).toMatchObject([{ key: said }])
    expect(leaf > 1.1 * tried[0]).toBe(said === 'memory.change.meshLeaf')
  })

  // A level less gave the leaves twice the size where the memory was a little short.
  it.each([
    [1.9, 1],
    [1.5, 1],
    [1.1, 1],
    [2, 0.05],
  ])('has leaves as small as a step of %d GiB holds, to a quarter of an octave', async (gib, trianglesPerNode) => {
    const auto = { depth: 0, leafSpacings: 1, maxTriangles: 100_000, maxSolveTurns: 1, trianglesPerNode }
    const { leaf, tried, changes } = await prepare({ stepBytes: gib * GiB, ...auto })
    expect(changes).toMatchObject([{ key: 'memory.change.meshLeaf' }])
    expect(changes[0].params.times).toBeCloseTo(leaf / tried[0], 1)
    // One that is smaller by a quarter of an octave was tried, and does not do.
    expect(tried.some((one) => Math.abs(Math.log2(leaf / one) - 0.25) < 0.03)).toBe(true)
  })

  it('is tiles above 12 GiB of heap, however much memory is free', async () => {
    const { plan } = await prepare({ stepBytes: 64 * GiB, depth: DEPTH + 1, minLeafSpacings: 0.1 })
    expect(plan.depth).toBe(DEPTH + 1)
    expect(plan.share.tiling.tiles.length).toBeGreaterThan(1)
    expect(plan.solveBytes).toBeLessThanOrEqual(12 * GiB)
  })

  it('counts the turns by the working memory, whose tiles alone run side by side', async () => {
    const auto = { depth: 0, leafSpacings: 1, maxTriangles: 100_000, maxSolveTurns: 8 }
    const free = { stepBytes: 2 * GiB, ...auto }
    const { leaf } = await prepare({ ...free, workingBytes: 2 * GiB })
    expect((await prepare({ ...free, workingBytes: 0.5 * GiB, maxSolveTurns: 2 })).leaf).toBeGreaterThan(1.1 * leaf)
  })

  it('is tiles of the size asked after a larger solve ran out of memory, said before them', async () => {
    const { plan, changes } = await prepare({ stepBytes: 16 * GiB }, { maxSolveBytes: 2 * GiB })
    expect(plan.depth).toBe(DEPTH)
    expect(plan.solveBytes).toBeLessThanOrEqual(2 * GiB)
    expect(changes).toMatchObject([{ key: 'memory.change.meshTiles' }])
  })

  it('is a lower depth rather than tiles that solve little but their overlaps', async () => {
    const { plan, changes } = await prepare({ stepBytes: 0.36 * GiB })
    expect(plan.depth).toBeLessThan(DEPTH)
    expect(changes).toMatchObject([{ key: 'memory.change.meshDepth' }])
  })

  it('is a lower depth where the tiles are off, said before the solve', async () => {
    const { plan, changes } = await prepare({ stepBytes: 4 * GiB, tiles: 'off' })
    expect(plan).toMatchObject({ depth: DEPTH - 1, task: { whole: true } })
    expect(changes).toMatchObject([{ key: 'memory.change.meshDepth', params: { depth: DEPTH - 1, asked: DEPTH } }])
  })

  // Where the tiles are off, what a solve can have is one heap, not all the step has.
  it('says what one solve can have, where the step has more', async () => {
    const more = { depth: DEPTH + 1, minLeafSpacings: 0.1, tiles: 'off' }
    const { plan, notices } = await prepare({ stepBytes: 16 * GiB, ...more })
    expect(plan.depth).toBeLessThan(DEPTH + 1)
    expect(Number.parseFloat(notices[0].available)).toBeLessThanOrEqual(13)
    expect(Number.parseFloat(notices[0].need)).toBeGreaterThan(Number.parseFloat(notices[0].available))
  })

  // The join, the simplification and the colouring follow the solves, however small those
  // are: here about 4 GiB for the 262,144 samples of the ground.
  const many = { depth: 0, leafSpacings: 1, maxTriangles: 20e6, solvedTrianglesMargin: 9 }

  it.each([
    ['larger leaves, said before the start, where the step does not hold them', 4, [{ finish: 'yes' }]],
    ['the leaves asked, with nothing to say, where it does', 16, []],
  ])('plans for what follows the solves: %s', async (_name, gib, said) => {
    const { plan, leaf, tried, changes } = await prepare({ stepBytes: gib * GiB, ...many })
    expect(leaf > 1.1 * tried[0]).toBe(said.length > 0)
    expect(plan.heldBytes + plan.solveBytes + plan.finishBytes).toBeLessThanOrEqual(gib * GiB)
    expect(changes.map((c) => c.params)).toMatchObject(said)
  })

  it('gives, where the finish does not fit, the memory of tiles and finish as what is needed', async () => {
    // A depth finer than the ground's samples, whose one solve is many times a tile's.
    const fine = { ...many, depth: DEPTH + 1, minLeafSpacings: 0.1 }
    const { notices } = await prepare({ stepBytes: 4 * GiB, ...fine })
    // The input, one tile of at most 3 GiB and the finish; not the whole solve.
    const { finishBytes } = (await prepare({ stepBytes: 64 * GiB, ...fine })).plan
    const tiled = (0.25 * GiB + 3 * GiB + finishBytes) / GiB
    expect(Number.parseFloat(notices[0].need)).toBeLessThanOrEqual(tiled + 0.1)
    expect(Number.parseFloat(notices[0].need)).toBeGreaterThan(Number.parseFloat(notices[0].available))
  })

  // One worker does the solves and what follows them; more than one give the solver's heaps up
  // between. The tiles, and so the mesh, are the same.
  it('is the same for one worker as for a pool', async () => {
    const planned = async (op) => {
      const said = []
      const emit = (ev, [a]) => {
        if (ev === 'notice') said.push(a.change.key)
        if (ev === 'log') said.push(...(a.match(/depth \d+ \(leaf|in \d+ tiles \([^)]*\)/g) ?? []))
      }
      const settings = { mergeCell: 1, inputBytes: 0.25 * GiB, stepBytes: 6 * GiB, ...many }
      // The solver is not there: what was said before it is the plan.
      const ops = makeMeshOps()
      await ops[op]([{ dense: ground, settings, runId: 'r' }], { emit }).catch(() => {})
      return said
    }
    const pool = await planned('meshPrepare')
    expect(pool.length).toBeGreaterThan(0)
    expect(await planned('meshify')).toEqual(pool)
  })

  describe('with nothing that ends the surface at the samples', () => {
    const lower = [{ key: 'memory.change.meshDepth', params: { depth: DEPTH - 2, asked: DEPTH } }]
    const open = { trim: 'off' }

    // How far such a surface goes shows only when it is taken out, and a solve that may
    // pass 12 GiB of heap is not started, however much the step has.
    it.each([
      ['alone', {}],
      ['but a distance trim, however wide', { distanceTrim: 1000 }],
    ])('%s: is planned by the most it can take, though the step has all that a heap can be', async (_name, more) => {
      const { plan, changes } = await prepare({ stepBytes: 17 * GiB, ...open, ...more })
      expect(plan).toMatchObject({ depth: DEPTH - 2, task: { whole: true } })
      expect(plan.solveBytes).toBeLessThanOrEqual(12 * GiB)
      expect(changes).toMatchObject(lower)
    })

    it('is a lower depth at once where the step has less', async () => {
      const { plan, changes } = await prepare({ stepBytes: 16 * GiB, ...open })
      expect(plan).toMatchObject({ depth: DEPTH - 2, task: { whole: true } })
      expect(changes).toMatchObject(lower)
    })

    it('is tiles there where those fit, and not a solve that can pass what the step has', async () => {
      const { plan, changes } = await prepare({
        stepBytes: 4.6 * GiB,
        ...open,
        depth: DEPTH - 2,
        tileHeapBytes: 8 * GiB,
      })
      expect(plan).toMatchObject({ depth: DEPTH - 2 })
      expect(plan.heldBytes + plan.solveBytes + plan.finishBytes).toBeLessThanOrEqual(4.6 * GiB)
      expect(changes).toMatchObject([{ key: 'memory.change.meshTiles' }])
    })

    it('tries no depth but the one asked, and nothing that does not fit without that surface', async () => {
      const { plan, changes } = await prepare({ stepBytes: 17 * GiB, ...open, depth: DEPTH + 1, minLeafSpacings: 0.1 })
      expect(plan).toMatchObject({ depth: DEPTH - 2 })
      expect(changes).toMatchObject([{ key: 'memory.change.meshDepth' }])
    })
  })

  it('is refused, with the memory needed and available, when no depth fits', async () => {
    const { error, changes } = await prepare({ stepBytes: 0.3 * GiB })
    expect(error.msg).toMatchObject({ key: 'memory.refused', params: { available: '307 MB' } })
    expect(changes).toEqual([])
  })

  it.each([
    ['tiles, with nothing said', 'auto', DEPTH, []],
    ['a lower depth where the tiles are off', 'off', DEPTH - 1, [{ key: 'memory.change.meshDepth' }]],
  ])('without Memory64 is %s', async (_name, tiles, depth, said) => {
    caps.memory64 = false
    const { plan, changes } = await prepare({ stepBytes: 16 * GiB, tiles })
    expect(plan.depth).toBe(depth)
    expect(plan.solveBytes).toBeLessThanOrEqual(HEAP32_BYTES)
    expect(changes).toMatchObject(said)
  })
})
