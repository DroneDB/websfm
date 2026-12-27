import { describe, it, expect, vi } from 'vitest'
import { createDepthHelpers } from './depthHelpers.js'

// A photo of 4×2 grey pixels, for the jobs that run without a helper.
const rasterize = async () => ({ data: null, channel: new Uint8Array(8), width: 4, height: 2, scale: 1 })
const job = { url: 'a', maxDim: 4, meta: {}, mask: null }

// A stand-in for a helper worker: `loads` false fails as a script that does not load.
// `answer(worker, message)` is what it does with a job.
function fakeWorker({ loads = true, answer } = {}) {
  const worker = {
    terminated: false,
    postMessage: (m) => queueMicrotask(() => answer?.(worker, m)),
    terminate: () => (worker.terminated = true),
  }
  queueMicrotask(() => (loads ? worker.onmessage({ data: { ready: true } }) : worker.onerror({ message: 'no' })))
  return worker
}

async function helpersOf(answers, options = {}) {
  const made = [],
    said = []
  const helpers = await createDepthHelpers({
    rasterize,
    count: answers.length,
    spawn: () => {
      const w = fakeWorker(answers[made.length])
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

  it('gives jobs to its helpers and ends them', async () => {
    const { helpers, made } = await helpersOf([done, done])
    expect(helpers.count).toBe(2)
    await expect(helpers.prepare(job)).resolves.toBe('prepare')
    helpers.close()
    expect(made.map((w) => w.terminated)).toEqual([true, true])
  })

  // What a helper does with its job, and how long the run waits for it.
  it.each([
    ['dies', { answer: (w) => w.onerror({ message: 'gone' }) }, {}],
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
