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
// A job that answers with its result and asks for the worker to be replaced.
vi.mock('./ops/sfm.js', () => ({
  makeSfmOps: () => ({ reconstruct: () => ({ result: 'model', retire: 'the solver trapped' }) }),
}))
// ONNX Runtime, whose WebAssembly traps in the session.
vi.mock('../core/features/ort.js', async (original) => ({
  ...(await original()),
  resolveBackend: async () => 'webgpu',
  createSession: async () => {
    throw new WebAssembly.RuntimeError('unreachable')
  },
}))
vi.mock('../core/models/modelCache.js', () => ({ modelBytes: async () => new Uint8Array(1) }))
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

  // (computeClient.test.js: `fatal` has the worker replaced.)
  it('says that a trap under FlexGlue is fatal, and an error of the GPU', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await import('./compute.worker.js')
    self.postMessage.mockClear()
    const photo = { key: 'a', kpts: Float32Array.of(1, 1), size: [1, 1] }
    await self.onmessage({ data: { id: 9, op: 'matchFlexGlue', args: [{ a: photo, b: photo }] } })
    expect(self.postMessage.mock.calls.at(-1)[0]).toMatchObject({ id: 9, ok: false, fatal: true, errorCode: 'gpu' })
  })

  it('gives a result and has the worker replaced when the job asks for it', async () => {
    await import('./compute.worker.js')
    self.postMessage.mockClear()
    await self.onmessage({ data: { id: 11, op: 'reconstruct', args: [{}] } })
    expect(self.postMessage.mock.calls.at(-1)[0]).toMatchObject({
      id: 11,
      ok: true,
      result: 'model',
      fatal: true,
      error: 'the solver trapped',
    })
  })
})
