import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { fakeLocks } from '../../utils/webLocks.testutil.js'

// The worker's own code, for the order that matters: the solve's lock before the memory.
const order = vi.hoisted(() => [])
vi.mock('../../wasm/mesh-mt/mesh.js', () => ({
  default: async () => ({ memory: { buffer: new ArrayBuffer(8) } }),
  pool_new: () => order.push('pool'),
  pool_end: () => order.push('pool ends'),
  pool_thread: () => order.push('thread returns'),
  last_panic: () => '',
}))
vi.mock('./meshSolve.js', () => ({
  stagedPoisson: () => () => (order.push('solve'), { bytes: new Uint8Array(1), stats: new Float64Array(1) }),
}))
vi.stubGlobal('self', { postMessage: vi.fn(), close: () => order.push('closes') })

beforeAll(async () => {
  vi.stubGlobal('navigator', { locks: fakeLocks() })
  // As far as a solver gets here: it compiles its module once it holds the lock.
  vi.spyOn(WebAssembly, 'compileStreaming').mockRejectedValue(new Error('no module'))
  vi.stubGlobal('fetch', () => {})
  await import('./meshThreads.worker.js')
})
afterAll(() => vi.unstubAllGlobals())

const said = () => self.postMessage.mock.calls.map(([m]) => m)

describe('a worker of a threaded solve', () => {
  it.each([
    ['a thread', { hold: 'a' }, 'a', [{ held: true }]],
    ['the solver', { solve: { args: {}, threads: 2, lock: 'b', failures: 'f' } }, 'b', [{ held: true }]],
  ])('%s asks for memory only once it holds the lock', async (_, message, lock, first) => {
    self.postMessage.mockClear()
    WebAssembly.compileStreaming.mockClear()
    // Whoever waits for older solves to end holds the lock alone.
    let free
    const alone = navigator.locks.request(`websfm:${lock}`, () => new Promise((resolve) => (free = resolve)))
    self.onmessage({ data: message })
    await navigator.locks.request('another', () => {})
    expect([said(), WebAssembly.compileStreaming.mock.calls]).toEqual([[], []])
    free()
    await alone
    await vi.waitFor(() => expect(said().slice(0, 1)).toEqual(first))
    // It holds it on: nobody gets it alone.
    const taken = await navigator.locks.request(`websfm:${lock}`, { ifAvailable: true }, (got) => got)
    expect(taken).toBe(null)
  })
  // One left blocked in a wait would keep the heap for seconds.
  it('closes itself when the pool has ended, which the solver sees to before it answers', async () => {
    WebAssembly.compileStreaming.mockResolvedValueOnce({})
    self.postMessage.mockImplementation((m) => m.solved && order.push('answers'))
    self.onmessage({ data: { solve: { args: {}, threads: 0, lock: 'c', failures: 'f' } } })
    await vi.waitFor(() => expect(order).toEqual(['pool', 'solve', 'pool ends', 'answers', 'closes']))
    order.length = 0
    self.onmessage({ data: { thread: { module: {}, memory: {}, failures: 'f' } } })
    await vi.waitFor(() => expect(order).toEqual(['thread returns', 'closes']))
  })
})
