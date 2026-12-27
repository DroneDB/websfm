import { describe, it, expect } from 'vitest'
import { createDepthHelpers } from './depthHelpers.js'

// A photo of 4×2 grey pixels, for the jobs that run without a helper.
const rasterize = async () => ({ data: null, channel: new Uint8Array(8), width: 4, height: 2, scale: 1 })
const job = { url: 'a', maxDim: 4, meta: {}, mask: null }

// A stand-in for a helper worker: `loads` false fails as a script that does not load.
function fakeWorker({ loads = true, answer } = {}) {
  const worker = {
    terminated: false,
    postMessage: (m) => queueMicrotask(() => answer?.(worker, m)),
    terminate: () => (worker.terminated = true),
  }
  queueMicrotask(() => (loads ? worker.onmessage({ data: { ready: true } }) : worker.onerror({ message: 'no' })))
  return worker
}

describe('createDepthHelpers', () => {
  it('runs a job itself where no helper loads', async () => {
    const helpers = await createDepthHelpers({ rasterize, count: 2, spawn: () => fakeWorker({ loads: false }) })
    expect(helpers.count).toBe(0)
    expect((await helpers.prepare(job)).gray).toHaveLength(8)
  })

  it('gives jobs to its helpers, fails the ones of a helper that dies and ends them', async () => {
    const made = []
    const spawn = () => {
      const w = fakeWorker({
        answer: (self, { id, op }) => {
          if (made.indexOf(self) === 0) self.onmessage({ data: { id, ok: true, result: op } })
          else self.onerror({ message: 'gone' })
        },
      })
      made.push(w)
      return w
    }
    const helpers = await createDepthHelpers({ rasterize, count: 2, spawn })
    expect(helpers.count).toBe(2)
    const first = helpers.prepare(job)
    const second = helpers.prepare(job)
    await expect(first).resolves.toBe('prepare')
    await expect(second).rejects.toThrow('gone')
    await expect(helpers.prepare(job)).resolves.toBe('prepare')
    helpers.close()
    expect(made.map((w) => w.terminated)).toEqual([true, true])
  })
})
