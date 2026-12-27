import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { fakeLocks } from '../../utils/webLocks.testutil.js'

// The worker's own code, for the order that matters: the solve's lock before the memory.
const wasm = vi.hoisted(() => ({ default: vi.fn(async () => ({ memory: { buffer: new ArrayBuffer(8) } })) }))
vi.mock('../../wasm/mesh-mt/mesh.js', () => ({ ...wasm, pool_thread: () => {}, last_panic: () => '' }))
vi.stubGlobal('self', { postMessage: vi.fn() })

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
})
