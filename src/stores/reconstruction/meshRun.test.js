import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

const GiB = 2 ** 30
// The pool, by the order of what the run asks of it, and what the solver worker answers.
const pool = vi.hoisted(() => ({ calls: [], inputs: [], prepare: null, solve: null, size: 8, most: 8 }))
vi.mock('../../workers/computeClient.js', () => ({
  get POOL_SIZE() {
    return pool.size
  },
  get MAX_POOL_SIZE() {
    return pool.most
  },
  SPARE_WORKER: -1,
  isAbort: (err) => err?.name === 'AbortError',
  releaseIdleWorkers: ({ keep = [] } = {}) => pool.calls.push(['end all but', ...keep]),
  endIdleWorkers: () => pool.calls.push(['end idle']),
  recycleWorker: (w) => pool.calls.push(['fresh', w]),
  meshify: vi.fn(),
  meshPrepare: async (input, { worker }) => {
    pool.calls.push(['prepare', worker])
    pool.inputs.push(input)
    return pool.prepare(input)
  },
  meshTile: async (input, { worker }) => {
    pool.calls.push(['solve', worker])
    return pool.solve(input)
  },
  meshFinish: async ({ results }, { worker }) => {
    pool.calls.push(['finish', worker, results.length])
    pool.finish?.(results)
    return { mesh: { nVerts: 3, count: 1, pos: new Float32Array(9), idx: new Uint32Array(3), summary: {} } }
  },
}))
const notices = vi.hoisted(() => [])
vi.mock('../../composables/useToasts.js', () => ({ showToast: (title, o) => notices.push(o.detail) }))

const { createMeshRun } = await import('./meshRun.js')
const { meshRunSettings } = await import('../../core/runSettings.js')
const { ledger, registerHolder, setMemoryRuntime } = await import('../memory.js')
const { THREADS_FAILED, markSolveMemory } = await import('../../core/products/meshQuality.js')

const task = { whole: true, input: { pos: new Float32Array(3), nrm: new Float32Array(3), wgt: new Float32Array(1) } }
// `n` tiles of one size, or of the sizes given.
const share = (n, bytes = Array(n).fill(3 * GiB)) => {
  const pos = new Float32Array(3)
  const tile = { core: { a0: -Infinity, a1: Infinity, b0: -Infinity, b1: Infinity }, samples: 1 }
  const tiling = { axes: [0, 1], overlap: 12, tiles: bytes.map((b) => ({ ...tile, bytes: b })) }
  return { sub: { pos, nrm: pos, wgt: null }, grid: { origin: [0, 0, 0], leaf: 1 }, tiling, solveArgs: { depth: 9 } }
}

function setup(extra = {}) {
  const dense = { id: 'd', name: 'Dense', kind: 'dense', count: 1, pos: new Float32Array(3), nrm: new Float32Array(3) }
  const deps = {
    cancelled: (err) => err?.name === 'AbortError',
    activeRegion: () => null,
    clipToRegion: () => null,
    clouds: ref([dense, { id: 'm', kind: 'mesh' }]),
    denseSummary: ref(null),
    log: vi.fn(),
    meshSources: ref([dense]),
    meshSource: ref(dense),
    reconStatus: ref('idle'),
    save: vi.fn(),
    upsertMeshCloud: vi.fn(() => ({ name: 'Mesh' })),
    ...extra,
  }
  return { deps, run: createMeshRun(deps) }
}
const budget = (gib, more) => ({ memBudgetBytes: gib * GiB, ramBudgetBytes: gib * GiB, ...more })

beforeEach(() => {
  pool.calls.length = pool.inputs.length = notices.length = 0
  pool.finish = null
  pool.size = pool.most = 8
  pool.prepare = () => ({ depth: 9, solveBytes: 5 * GiB, heldBytes: GiB, task })
  pool.solve = () => ({ solved: {}, solveMs: 1 })
  registerHolder('project', () => ({ bytes: 0, pool: 0 }))
  setMemoryRuntime(() => ({}), { automaticBytes: 16 * GiB })
})

const outOf = (bits, needBytes) => markSolveMemory(new Error('unreachable'), { depth: 9, bits, needBytes })

describe('Build Mesh over the pool', () => {
  // The step's working memory is what is free beside the project: the pages of the texture
  // follow the user's total, which the settings carry from before the step.
  it.each([
    [5, 8],
    [10, 16],
  ])('textures with a total of %i GB on at most %i atlas pages, whatever the project holds', async (gib, pages) => {
    registerHolder('project', () => ({ bytes: 2 * GiB, pool: 0 }))
    pool.prepare = () => ({ depth: 9, solveBytes: GiB, heldBytes: GiB / 2, task })
    let textured
    const { run } = setup({
      mainSparseCloud: ref({ cameras: new Map([[1, {}]]) }),
      textureForMesh: async (_mesh, settings) => {
        textured = settings
        throw new Error('no photo')
      },
    })
    await run.generateMesh(meshRunSettings({ texture: true }, budget(gib, { memCapacityBytes: gib * GiB })))
    expect(textured.maxPages).toBe(pages)
  })

  it('ends the solver before the mesh is made, and every worker of it before the texture', async () => {
    registerHolder('project', () => ({ bytes: 2 * GiB, pool: 0 }))
    let textured
    const { run } = setup({
      mainSparseCloud: ref({ cameras: new Map([[1, {}]]) }),
      textureForMesh: async (_mesh, settings) => {
        textured = settings
        pool.calls.push(['texture'])
        throw new Error('no photo')
      },
    })
    await run.generateMesh({ ...budget(12), texture: {} })
    // The texture plans with what a run of its own gets.
    expect(textured).toMatchObject({ ramBudgetBytes: 12 * GiB })
    expect(pool.calls).toEqual([
      ['end all but'],
      ['prepare', 0],
      ['solve', 1],
      ['end all but', 0],
      ['finish', 0, 1],
      ['end idle'],
      ['texture'],
    ])
  })

  it('meshes a cloud kept in its octree from the arrays read for the run', async () => {
    const lod = { layout: { normals: true } }
    const kept = { id: 'd', name: 'Dense', kind: 'dense', count: 1, pos: null, keptInOctree: true, lod }
    const arrays = { pos: new Float32Array([1, 2, 3]), col: null, nrm: new Float32Array([0, 0, 1]) }
    const read = []
    const { run } = setup({
      clouds: ref([kept]),
      meshSources: ref([kept]),
      meshSource: ref(kept),
      holdCloudPoints: (list, run) => {
        read.push(...list)
        return run(async () => (c) => ({ ...c, ...arrays }))
      },
    })
    await run.generateMesh(budget(12))
    expect(read).toEqual([kept])
    expect(pool.inputs[0].dense.pos).toEqual(arrays.pos)
  })

  it('reserves the input and the solves that run at once', async () => {
    let reserved
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(5) })
    pool.solve = () => {
      reserved ??= ledger.used()
      return { part: {} }
    }
    await setup().run.generateMesh(budget(12))
    // 12 GiB: the input and three solves of 3 GiB.
    expect(reserved).toBe(10 * GiB)
    expect(new Set(pool.calls.filter(([c]) => c === 'solve').map(([, w]) => w))).toEqual(new Set([1, 2, 3]))
    expect(pool.calls.filter(([c]) => c === 'solve').length).toBe(5)
    expect(ledger.used()).toBe(0)
  })

  it.each([
    ['the working memory of one step leaves room for the open project', {}, 2],
    // A total has the project out of the step's memory already: 24 GiB give 16 to a step.
    ['a total of the tab does not take it twice', { memCapacityBytes: 24 * GiB }, 5],
  ])('%s', async (_name, more, workers) => {
    registerHolder('project', () => ({ bytes: 4 * GiB, pool: 0 }))
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(6) })
    await setup().run.generateMesh({ ...budget(12), ...more })
    expect(Math.max(...pool.calls.filter(([c]) => c === 'solve').map(([, w]) => w))).toBe(workers)
  })

  // A budget kept from before it was the tab's total says nothing of the computer: one solve
  // then gets what the automatic total, 16 GiB here, leaves free.
  it.each([
    ['a project larger than the budget', 3, 2, 12],
    ['a project inside it', 1.4, 2, 13.6],
    ['a total of the tab: all that is free, not a step’s share', 1.4, 10, 7.6, true],
  ])('gives one solve %s', async (_name, held, gib, free, total) => {
    registerHolder('project', () => ({ bytes: held * GiB, pool: 0 }))
    pool.prepare = () => ({ depth: 9, solveBytes: 6 * GiB, heldBytes: GiB, task })
    const { deps, run } = setup()
    await run.generateMesh({ ...budget(gib), ...(total ? { memCapacityBytes: gib * GiB } : {}) })
    expect(pool.inputs[0].settings.stepBytes / GiB).toBeCloseTo(free)
    expect(deps.upsertMeshCloud).toHaveBeenCalledOnce()
    expect(notices).toEqual([])
  })

  it.each([
    ['the vertical of the model with a computed cloud', false, [0, 0, 1]],
    ['no vertical with an imported cloud, which need not be in its frame', true, null],
  ])('hands the solver %s', async (_name, imported, up) => {
    const { deps } = setup()
    const cloud = { ...deps.meshSource.value, imported }
    const { run } = setup({
      clouds: ref([cloud]),
      meshSource: ref(cloud),
      meshSources: ref([cloud]),
      vertical: () => [0, 0, 1],
    })
    await run.generateMesh(budget(12))
    expect(pool.inputs[0].settings.up).toEqual(up)
  })

  it('solves again on the 64-bit solver once its memory is reserved and the stopped worker is gone', async () => {
    const asked = []
    pool.solve = (input) => {
      asked.push([
        input.bits,
        input.roomBytes / GiB,
        ledger.used() / GiB,
        pool.calls.filter(([c]) => c === 'fresh').length,
      ])
      if (input.bits === 32) throw outOf(64, 8 * GiB)
      return { solved: {} }
    }
    const { deps, run } = setup()
    await run.generateMesh({ ...budget(24), memCapacityBytes: 24 * GiB })
    // The solver, its room, what is reserved with the input's 1 GiB, the workers replaced.
    expect(asked).toEqual([
      [32, 5, 6, 0],
      [64, 8, 9, 1],
    ])
    expect(deps.upsertMeshCloud).toHaveBeenCalledOnce()
  })

  it('solves again on a fresh worker without threads after the threaded solver failed', async () => {
    const asked = []
    pool.solve = (input) => {
      asked.push([input.threads ?? true, pool.calls.filter(([c]) => c === 'fresh').length])
      if (asked.length === 1) throw Object.assign(new Error('a thread of it stopped'), { code: THREADS_FAILED })
      return { solved: {} }
    }
    const { deps, run } = setup()
    await run.generateMesh(budget(12))
    expect(asked).toEqual([
      [true, 0],
      [false, 1],
    ])
    expect(deps.upsertMeshCloud).toHaveBeenCalledOnce()
  })

  it.each([
    ['one at a time, on the threads and with their memory', 6, true, 3.25],
    ['side by side, on one thread each', 12, false, 3],
  ])('solves tiles %s', async (_name, gib, threads, room) => {
    pool.prepare = () => ({
      depth: 9,
      solveBytes: 3 * GiB,
      heldBytes: GiB,
      tileThreadBytes: GiB / 4,
      share: share(4),
    })
    const asked = []
    pool.solve = ({ roomBytes, ...solve }) => {
      asked.push([roomBytes / GiB, solve.threads])
      return { part: {} }
    }
    await setup().run.generateMesh(budget(gib))
    expect(asked).toEqual(Array(4).fill([room, threads]))
  })

  it('solves every tile on one thread once the threads failed on one', async () => {
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, tileThreadBytes: GiB / 4, share: share(3) })
    const asked = []
    pool.solve = ({ threads }) => {
      asked.push(threads)
      if (asked.length === 1) throw Object.assign(new Error('a thread of it stopped'), { code: THREADS_FAILED })
      return { part: {} }
    }
    await setup().run.generateMesh(budget(6))
    // The one that failed, again, and the two after it.
    expect(asked).toEqual([true, false, false, false])
  })

  it('names the simplification that follows one solve', async () => {
    pool.prepare = () => ({ depth: 9, solveBytes: GiB, heldBytes: GiB, finishBytes: GiB, simplifyTo: 100, task })
    pool.solve = () => ({ solved: { nTris: 200 } })
    const labels = []
    await setup().run.generateMesh(budget(12), (_d, _t, label) => labels.push(label?.key))
    expect(labels).toContain('progress.label.simplifying')
  })

  it('does not start the join where the step does not hold it', async () => {
    pool.prepare = () => ({ depth: 9, solveBytes: GiB, heldBytes: GiB, finishBytes: 64 * GiB, share: share(2) })
    pool.solve = () => ({ part: {} })
    const { deps, run } = setup()
    await run.generateMesh(budget(12))
    expect(pool.calls.filter(([c]) => c === 'finish')).toEqual([])
    expect(deps.reconStatus.value).toBe('error')
  })

  it('gives the tiles to the join in their order, whichever ends first', async () => {
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(5) })
    pool.solve = async ({ task }) => {
      // The later a tile, the sooner it ends.
      for (let k = task.index; k < 5; k++) await new Promise((ok) => setTimeout(ok))
      return { part: {}, index: task.index }
    }
    let joined
    pool.finish = (results) => (joined = results.map((r) => r.index))
    await setup().run.generateMesh(budget(12))
    expect(joined).toEqual([0, 1, 2, 3, 4])
  })

  it('runs fewer tiles at once when one needs more than its share', async () => {
    let now = 0
    const beside = []
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(6) })
    pool.solve = async ({ task, roomBytes, bits }) => {
      now += roomBytes / GiB
      beside.push([roomBytes / GiB, now])
      await new Promise((ok) => setTimeout(ok))
      now -= roomBytes / GiB
      if (bits === 32 && task.index === 1) throw outOf(64, 7 * GiB)
      return { part: {} }
    }
    await setup().run.generateMesh(budget(10))
    expect(beside.length).toBeGreaterThanOrEqual(7)
    expect(Math.max(...beside.map(([, all]) => all))).toBeLessThanOrEqual(9)
    // The large one had no other beside it.
    for (const [own, all] of beside) if (own === 7) expect(all).toBe(7)
  })

  // The largest tile set how many ran at once, and half of the memory lay idle.
  it('runs as many tiles at once as the memory holds of their own sizes, the large ones first', async () => {
    let now = 0
    const beside = []
    const sizes = [1, 3, 1, 2, 1, 1].map((gib) => gib * GiB)
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(6, sizes) })
    pool.solve = async ({ roomBytes }) => {
      now += roomBytes / GiB
      beside.push([roomBytes / GiB, now])
      await new Promise((ok) => setTimeout(ok))
      now -= roomBytes / GiB
      return { part: {} }
    }
    await setup().run.generateMesh(budget(8))
    // 7 GiB beside the input: a tile of 3, one of 2, two of 1.
    expect(beside.slice(0, 4)).toEqual([[3, 3], [2, 5], [1, 6], [1, 7]]) // prettier-ignore
    expect(Math.max(...beside.map(([, all]) => all))).toBe(7)
  })

  // Worker 0 holds the run: a computer of 4 threads, with a pool of 3, had two of them solving.
  it.each([
    ['one more beside a pool of 3', 3, 3, 12, [1, 2, -1]],
    ['one more beside a pool of 2', 2, 2, 12, [1, -1]],
    ['none more where the memory holds two', 3, 3, 8, [1, 2]],
    ['none more beside a pool the user made smaller', 2, 3, 12, [1]],
    ['none more beside a pool of 4', 4, 4, 12, [1, 2, 3]],
  ])('solves tiles on a small computer with %s', async (_name, size, most, gib, slots) => {
    Object.assign(pool, { size, most })
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(5) })
    pool.solve = () => ({ part: {} })
    await setup().run.generateMesh(budget(gib))
    expect(new Set(pool.calls.filter(([c]) => c === 'solve').map(([, w]) => w))).toEqual(new Set(slots))
  })

  it('is planned again in smaller solves when one runs out of memory and nothing larger is free', async () => {
    pool.solve = () => {
      if (pool.inputs.length > 1) return { solved: {} }
      throw outOf(64, 9 * GiB)
    }
    const { deps, run } = setup()
    await run.generateMesh({ ...budget(10), memCapacityBytes: 10 * GiB })
    expect(pool.inputs.map((i) => i.maxSolveBytes)).toEqual([undefined, 2.5 * GiB])
    expect(deps.upsertMeshCloud).toHaveBeenCalledOnce()
  })
})

describe('Build Mesh on a computer with less than its budget', () => {
  it('solves as many tiles at once as the computer has room for', async () => {
    setMemoryRuntime(() => ({}), { automaticBytes: 5 * GiB, reportedBytes: 8 * GiB })
    pool.prepare = () => ({ depth: 9, solveBytes: 3 * GiB, heldBytes: GiB, share: share(4) })
    const { deps, run } = setup()
    await run.generateMesh(budget(12))
    expect(new Set(pool.calls.filter(([c]) => c === 'solve').map(([, w]) => w))).toEqual(new Set([1, 2]))
    expect(pool.inputs[0].settings.stepBytes).toBe(7 * GiB)
    // Tiles side by side, and the turns a plan counts, keep to the working memory.
    expect(pool.inputs[0].settings.workingBytes).toBe(7 * GiB)
    expect(deps.upsertMeshCloud).toHaveBeenCalledOnce()
  })
})

describe('Build Mesh that makes no mesh', () => {
  it.each([
    ['fails', new Error('index out of bounds'), 'error'],
    ['is cancelled', Object.assign(new Error('mesh cancelled'), { name: 'AbortError' }), 'running'],
  ])('keeps the mesh there was and ends its workers when it %s', async (_name, error, status) => {
    pool.solve = () => {
      throw error
    }
    const { deps, run } = setup()
    const before = [...deps.clouds.value]
    expect(await run.generateMesh(budget(12))).toBeUndefined()
    expect(deps.upsertMeshCloud).not.toHaveBeenCalled()
    expect(deps.save).not.toHaveBeenCalled()
    expect(deps.clouds.value).toEqual(before)
    expect(deps.reconStatus.value).toBe(status)
    expect(pool.calls.at(-1)).toEqual(['end idle'])
  })
})
