import { describe, it, expect, vi, afterAll } from 'vitest'

// The message loop, with one operation that looks at its signal.
const at = vi.hoisted(() => ({ signals: new Map() }))
vi.mock('./ops/lod.js', () => ({
  makeLodOps: () => ({
    buildLod: ([name], { signal }) => {
      at.signals.set(name, signal)
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error(`${name} stopped, its files closed`)))
        if (!signal) resolve({ result: name })
      })
    },
  }),
}))
vi.stubGlobal('self', { postMessage: vi.fn() })
afterAll(() => vi.unstubAllGlobals())

describe('the message loop of a compute worker', () => {
  it('gives up the job a stop names, which answers when it has stopped, and no other', async () => {
    await import('./compute.worker.js')
    const send = (data) => self.onmessage({ data })
    const answers = () => self.postMessage.mock.calls.map(([m]) => m).filter((m) => m.id)
    send({ id: 1, op: 'buildLod', args: ['a'], stoppable: true })
    send({ id: 2, op: 'buildLod', args: ['b'], stoppable: true })
    send({ stop: 1 })
    await vi.waitFor(() => expect(answers()).toHaveLength(1))
    expect(answers()[0]).toMatchObject({ id: 1, ok: false, error: 'a stopped, its files closed', fatal: false })
    expect(at.signals.get('b').aborted).toBe(false)
    send({ stop: 1 }) // it has answered: nothing is left to stop
    await send({ id: 3, op: 'buildLod', args: ['c'] })
    expect(at.signals.get('c')).toBeUndefined()
    expect(answers().map((m) => m.id)).toEqual([1, 3])
  })
})
