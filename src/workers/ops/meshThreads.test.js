import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { solveOnThreads, threadCount } from './meshThreads.js'
import { fakeLocks } from '../../utils/webLocks.testutil.js'

// A solver worker that does what a test says once it has its job.
const solver = (run) => {
  const w = {
    terminate: vi.fn(),
    postMessage: ({ solve }) =>
      queueMicrotask(() => run({ say: (data) => w.onmessage({ data }), worker: w, job: solve })),
  }
  return w
}
const solve = (w, more = {}) =>
  solveOnThreads({ depth: 8 }, { threads: 4, emit: () => {}, lock: 'solves', makeWorker: () => w, ...more })

beforeEach(() => vi.stubGlobal('navigator', { locks: fakeLocks() }))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('a solve on threads', () => {
  it('gives what the solver made, with its progress, and ends the worker', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const w = solver(({ say, job }) => {
      expect(job).toMatchObject({ args: { depth: 8 }, threads: 4 })
      say({ started: true })
      say({ ev: 'progress', args: [1, 2] })
      // Past the start timeout: that one is for the start alone.
      vi.advanceTimersByTime(1000)
      say({ solved: { bytes: 'mesh' }, heapBytes: 9 })
    })
    const emit = vi.fn()
    expect(await solve(w, { emit, startMs: 10 })).toEqual({ bytes: 'mesh', heapBytes: 9 })
    expect(emit).toHaveBeenCalledWith('progress', [1, 2])
    expect(w.terminate).toHaveBeenCalledOnce()
  })

  it.each([
    ['its threads do not start', () => {}, 'did not start'],
    [
      'a thread traps while the solver waits for it',
      ({ say, job }) => {
        say({ started: true })
        const thread = new BroadcastChannel(job.failures)
        thread.postMessage({ why: 'unreachable (panicked at out of bounds)', heapBytes: 9 })
        thread.close()
      },
      'a thread of it stopped: unreachable (panicked at out of bounds)',
      9,
    ],
    ['the solver itself traps', ({ say }) => say({ error: 'capacity overflow', heapBytes: 9 }), 'capacity overflow', 9],
    [
      'its worker fails',
      ({ worker }) => worker.onerror({ message: 'no script', preventDefault: () => {} }),
      'no script',
    ],
  ])('fails, and ends the worker, when %s', async (_name, run, why, heapBytes = 0) => {
    const w = solver(run)
    const err = await solve(w, { startMs: 50 }).catch((e) => e)
    expect(err.message).toContain(why)
    expect(err).toMatchObject({ heapBytes, standing: false })
    expect(w.terminate).toHaveBeenCalledOnce()
  })

  // A worker holds the heap for as long as the browser takes to end it.
  const solverThatStays = () => {
    const locks = navigator.locks
    let ended
    const w = solver(async ({ say, job }) => {
      await new Promise((held) =>
        locks.request(`websfm:${job.lock}`, { mode: 'shared' }, () => (held(), new Promise((end) => (ended = end)))),
      )
      say({ held: true })
      say({ error: 'capacity overflow', heapBytes: 9 })
    })
    return { w, end: () => ended() }
  }

  it('is told to have failed once its workers have ended, not when they are told to', async () => {
    const { w, end } = solverThatStays()
    const told = vi.fn()
    const run = solve(w).catch(told)
    await vi.waitFor(() => expect(w.terminate).toHaveBeenCalled())
    // The lock is asked for by now: whatever could tell the failure sooner has had its turn.
    await navigator.locks.request('another', () => {})
    expect(told).not.toHaveBeenCalled()
    end()
    await run
    expect(told).toHaveBeenCalledOnce()
  })

  it('says that its heap still stands when the browser does not end them', async () => {
    const limit = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
    const { w } = solverThatStays()
    const run = solve(w).catch((e) => e)
    await vi.waitFor(() => expect(w.terminate).toHaveBeenCalled())
    limit.abort()
    expect(await run).toMatchObject({ standing: true, message: expect.stringContaining('did not end') })
    vi.restoreAllMocks()
  })
})

describe('the threads a solve can have', () => {
  const page = (isolated, cores, locks = fakeLocks()) => {
    vi.stubGlobal('crossOriginIsolated', isolated)
    vi.stubGlobal('navigator', { hardwareConcurrency: cores, locks })
    vi.stubGlobal('Worker', class {})
  }

  it.each([
    [true, 32, 8],
    [true, 6, 5],
    [true, 2, 0],
    [false, 32, 0],
  ])('are, on an isolated page %s with %i cores, %i', (isolated, cores, threads) => {
    page(isolated, cores)
    expect(threadCount()).toBe(threads)
  })

  it('are none without Web Locks: the end of a failed solve could not be told', () => {
    page(true, 32, null)
    expect(threadCount()).toBe(0)
  })
})
