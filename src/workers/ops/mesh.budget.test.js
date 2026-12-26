import { describe, expect, it, vi } from 'vitest'
import { makeMeshOps } from './mesh.js'
import { poissonHeapBytes, prepareMesh } from '../../core/products/mesh.js'

// The solver stands in: what is tested is decided before it runs.
vi.mock('../../wasm/mesh/mesh.js', () => ({
  default: async () => {},
  last_panic: () => '',
  PoissonMesher: {
    build: () => {
      throw new Error('solve')
    },
    build_on_grid: () => {
      throw new Error('solve')
    },
  },
}))
vi.mock('../../wasm/mesh-64/mesh.js', () => {
  throw new Error('no Memory64 here')
})

// A square of 200 × 200 points, one apart, facing up.
const cloud = () => {
  const side = 200
  const pos = new Float32Array(3 * side * side),
    nrm = new Float32Array(3 * side * side)
  for (let i = 0; i < side * side; i++) {
    pos.set([i % side, Math.floor(i / side), 0], 3 * i)
    nrm[3 * i + 2] = 1
  }
  return { count: side * side, pos, nrm }
}
const run = async (maxSolveBytes) => {
  const notices = []
  const emit = (ev, [a]) => ev === 'notice' && notices.push(a)
  const input = { dense: cloud(), settings: { depth: 8, mergeCell: 1, maxSolveBytes }, runId: 'r' }
  const error = await makeMeshOps()
    .meshPrepare([input], { emit })
    .then(
      () => null,
      (e) => e,
    )
  return { error, notices }
}
const solveBytes = (depth) => {
  const ctx = prepareMesh(cloud(), { depth, mergeCell: 1, tiles: 'off' })
  return poissonHeapBytes(ctx.sub.pos.length / 3, ctx.solveArgs.depth)
}

describe('a mesh whose solve does not fit the step', () => {
  it('is built at the highest depth that fits, said before the solve', async () => {
    expect(solveBytes(7)).toBeLessThan(solveBytes(8))
    const { error, notices } = await run(solveBytes(7))
    expect(error.message).toBe('solve')
    expect(notices).toMatchObject([
      { step: 'mesh', change: { key: 'memory.change.meshDepth', params: { depth: 7, asked: 8 } } },
    ])
  })

  it('does not start when no depth fits', async () => {
    const { error, notices } = await run(1)
    expect(error.msg).toMatchObject({ key: 'memory.refused' })
    expect(notices).toEqual([])
  })

  it('is left as asked when it fits', async () => {
    const { error, notices } = await run(solveBytes(8))
    expect(error.message).toBe('solve')
    expect(notices).toEqual([])
  })
})
