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
  const notices = []
  const emit = (ev, [a]) => ev === 'notice' && notices.push(a)
  const input = {
    dense: ground,
    settings: { depth: DEPTH, mergeCell: 1, inputBytes: 0.25 * GiB, ...settings },
    runId: 'r',
    ...more,
  }
  const { result: plan, error } = await ops.meshPrepare([input], { emit }).catch((e) => ({ error: e }))
  return { plan, error, changes: notices.map((n) => n.change) }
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
    // A step that holds the solve and no more keeps its plan.
    const tight = await prepare({ ...step, stepBytes: alone.heldBytes + alone.solveBytes })
    expect(tight.plan).toMatchObject({ depth: DEPTH - 1, solveBytes: alone.solveBytes, task: { whole: true } })
    expect(tight.changes).toEqual([])
  })

  // Auto at one spacing a leaf is depth 9 here; twice the leaf is depth 8.
  it.each([
    ['fine where its tiles follow one another a few times', 8, {}, DEPTH],
    ['at twice the leaf where they follow one another more often than that', 1, {}, DEPTH - 1],
    ['fine for a depth set by hand, whatever its tiles', 1, { depth: DEPTH }, DEPTH],
  ])('is solved %s', async (_name, maxSolveTurns, more, depth) => {
    const auto = { depth: 0, leafSpacings: 1, maxTriangles: 100_000, maxSolveTurns }
    const { plan, changes } = await prepare({ stepBytes: 2 * GiB, ...auto, ...more })
    expect(plan.depth).toBe(depth)
    expect(changes).toMatchObject([
      depth < DEPTH
        ? { key: 'memory.change.meshDepth', params: { depth, asked: DEPTH } }
        : { key: 'memory.change.meshTiles' },
    ])
  })

  // The cap on the filled leaves takes one level off here, and twice the point spacings a
  // leaf ask for the depth it left: the leaf is doubled from what was taken.
  it('is solved at twice the leaf where a cap on the triangles set the fine depth', async () => {
    const auto = { depth: 0, leafSpacings: 1, maxTriangles: 100_000, maxSolveTurns: 1, trianglesPerSample: 30 }
    const { plan, changes } = await prepare({ stepBytes: 1 * GiB, ...auto })
    expect(plan.depth).toBe(DEPTH - 2)
    expect(changes).toMatchObject([{ key: 'memory.change.meshDepth', params: { depth: DEPTH - 2, asked: DEPTH - 1 } }])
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
    expect((await prepare({ ...free, workingBytes: 2 * GiB })).plan.depth).toBe(DEPTH)
    expect((await prepare({ ...free, workingBytes: 0.5 * GiB, maxSolveTurns: 2 })).plan.depth).toBe(DEPTH - 1)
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

  describe('with nothing that ends the surface at the samples', () => {
    const lower = [{ key: 'memory.change.meshDepth', params: { depth: DEPTH - 2, asked: DEPTH } }]
    const open = { trim: 'off' }

    it.each([
      ['alone', {}],
      ['but a distance trim, however wide', { distanceTrim: 1000 }],
    ])('%s: tries the depth asked where the step has room for all that a solver’s heap can be', async (_name, more) => {
      const { plan, changes } = await prepare({ stepBytes: 17 * GiB, ...open, ...more })
      expect(plan).toMatchObject({ depth: DEPTH, tried: true, solveBytes: 16 * GiB, task: { whole: true } })
      expect(changes).toEqual([])
    })

    it('is a lower depth after that stopped, by the most it can take, said once', async () => {
      const ops = makeMeshOps()
      await prepare({ stepBytes: 17 * GiB, ...open }, {}, ops)
      const { plan, changes } = await prepare({}, { dense: undefined, settings: undefined, worstCase: true }, ops)
      expect(plan).toMatchObject({ depth: DEPTH - 2, tried: false, task: { whole: true } })
      expect(changes).toMatchObject(lower)
    })

    it('is a lower depth at once where the step has less', async () => {
      const { plan, changes } = await prepare({ stepBytes: 16 * GiB, ...open })
      expect(plan).toMatchObject({ depth: DEPTH - 2, tried: false, task: { whole: true } })
      expect(changes).toMatchObject(lower)
    })

    it('is tiles there where those fit, and not a solve that can pass what the step has', async () => {
      const { plan, changes } = await prepare({
        stepBytes: 4.55 * GiB,
        ...open,
        depth: DEPTH - 2,
        tileHeapBytes: 8 * GiB,
      })
      expect(plan).toMatchObject({ depth: DEPTH - 2, tried: false })
      expect(plan.heldBytes + plan.solveBytes).toBeLessThanOrEqual(4.55 * GiB)
      expect(changes).toMatchObject([{ key: 'memory.change.meshTiles' }])
    })

    it('tries no depth but the one asked, and nothing that does not fit without that surface', async () => {
      const { plan, changes } = await prepare({ stepBytes: 17 * GiB, ...open, depth: DEPTH + 1, minLeafSpacings: 0.1 })
      expect(plan).toMatchObject({ depth: DEPTH - 2, tried: false })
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
