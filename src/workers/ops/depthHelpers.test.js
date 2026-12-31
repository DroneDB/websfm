import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { createDepthHelpers } from './depthHelpers.js'
import { fakeLocks } from '../../utils/webLocks.testutil.js'

beforeAll(() => vi.stubGlobal('navigator', { locks: fakeLocks() }))
afterAll(() => vi.unstubAllGlobals())

// A photo of 4×2 grey pixels, for the jobs that run without a helper.
const rasterize = async () => ({ data: null, channel: new Uint8Array(8), width: 4, height: 2, scale: 1 })
const job = { url: 'a', maxDim: 4, meta: {}, mask: null }

// A stand-in for a helper worker: `loads` false fails as a script that does not load.
// `answer(worker, message)` is what it does with a job. It shares the lock of its name
// until it ends, `end()` or a termination.
function fakeWorker(name, { loads = true, answer } = {}) {
  const worker = {
    terminated: false,
    end: () => {},
    postMessage: (m) => queueMicrotask(() => answer?.(worker, m)),
    terminate: () => ((worker.terminated = true), worker.end()),
  }
  if (!loads) queueMicrotask(() => worker.onerror({ message: 'no' }))
  else
    navigator.locks.request(`websfm:${name}`, { mode: 'shared' }, () => {
      const lived = new Promise((end) => (worker.end = end))
      queueMicrotask(() => worker.onmessage({ data: { ready: true } }))
      return lived
    })
  return worker
}

async function helpersOf(answers, options = {}) {
  const made = [],
    said = []
  const helpers = await createDepthHelpers({
    rasterize,
    count: answers.length,
    spawn: (name) => {
      const w = fakeWorker(name, answers[made.length])
      made.push(w)
      return w
    },
    onFailure: (what) => said.push(what),
    ...options,
  })
  return { helpers, made, said }
}
const done = { answer: (w, { id, op }) => w.onmessage({ data: { id, ok: true, result: op } }) }

describe('createDepthHelpers', () => {
  it('does a job itself where no helper loads', async () => {
    const { helpers, said } = await helpersOf([{ loads: false }, { loads: false }])
    expect(helpers.count).toBe(0)
    expect((await helpers.prepare(job)).gray).toHaveLength(8)
    expect(said).toEqual(['2 of 2 helper workers did not load'])
  })

  it('posts of a photo only its own planes, not the memory they are part of', async () => {
    const posted = []
    const { helpers } = await helpersOf([{ answer: (w, { id, job }) => (posted.push(job), done.answer(w, { id })) }])
    const room = new Uint8Array(100).map((_, i) => i)
    const [channel, refMask] = [room.subarray(8, 16), room.subarray(16, 24)]
    await helpers.finish({ dm: {}, of: { rRef: { channel, width: 4, height: 2 }, refMask }, opts: {} })()
    const { rRef, refMask: mask } = posted[0].of
    expect([rRef.channel, mask]).toEqual([channel, refMask])
    expect([rRef.channel.buffer.byteLength, mask.buffer.byteLength]).toEqual([8, 8])
  })

  it('gives jobs to its helpers and ends them', async () => {
    const { helpers, made } = await helpersOf([done, done])
    expect(helpers.count).toBe(2)
    await expect(helpers.prepare(job)).resolves.toBe('prepare')
    helpers.close()
    expect(made.map((w) => w.terminated)).toEqual([true, true])
  })

  // What a helper does with its job, and how long the run waits for it.
  it.each([
    ['fails', { answer: (w) => w.onerror({ message: 'gone' }) }, {}],
    ['ends without a sign', { answer: (w) => w.end() }, {}],
    ['answers with an error', { answer: (w, { id }) => w.onmessage({ data: { id, ok: false, error: 'gone' } }) }, {}],
    ['never answers', { answer: () => {} }, { timeoutMs: 20 }],
  ])('does a job itself when its helper %s', async (_, helper, options) => {
    vi.useFakeTimers()
    const { helpers, said } = await helpersOf([helper], options)
    const first = helpers.prepare(job)
    // The only wait that needs the clock: the one for a helper that never answers.
    await vi.advanceTimersByTimeAsync(options.timeoutMs ?? 0)
    vi.useRealTimers()
    expect((await first).gray).toHaveLength(8)
    expect(said.at(-1)).toMatch(/^prepare is done on the depth worker instead/)
    // And the next, whether the helper lives or not.
    expect((await helpers.prepare(job)).gray).toHaveLength(8)
  })
})
