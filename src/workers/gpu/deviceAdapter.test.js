import { describe, it, expect, afterEach, vi } from 'vitest'

// A fresh realm (page or worker) whose requestAdapter gives `answers` in turn, then the
// last one again. `name` is a worker's name.
async function realm(answers, { name } = {}) {
  vi.resetModules()
  const requestAdapter = vi.fn(async () => (answers.length > 1 ? answers.shift() : answers[0]))
  vi.stubGlobal('navigator', { hardwareConcurrency: 2, gpu: { requestAdapter } })
  vi.stubGlobal('name', name)
  return { ...(await import('./deviceAdapter.js')), requestAdapter }
}

// The answer of one asking, its pauses run through.
async function answer(helper, options) {
  const asked = helper.requestGpuAdapter(options)
  await vi.advanceTimersByTimeAsync(3_000)
  return asked
}

const gpu = { info: { vendor: 'nvidia' } }

describe('requestGpuAdapter', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('asks again after an empty answer, and calls made meanwhile share the asking', async () => {
    vi.useFakeTimers()
    const helper = await realm([null, null, gpu])
    const both = [helper.requestGpuAdapter(), helper.requestGpuAdapter()]
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await Promise.all(both)).toEqual([gpu, gpu])
    expect(helper.requestAdapter).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['the flag of its info', { info: { isFallbackAdapter: true } }],
    ['the flag of an older browser', { info: {}, isFallbackAdapter: true }],
    ['its name', { info: { architecture: 'swiftshader' } }],
  ])('counts a software adapter, told by %s, as no GPU for good', async (_, adapter) => {
    vi.useFakeTimers()
    const helper = await realm([adapter])
    expect(await answer(helper)).toBeNull()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await answer(helper)).toBeNull()
    expect(helper.requestAdapter).toHaveBeenCalledTimes(1)
    // A check that runs a kernel on a software GPU asks for it by argument.
    expect(await answer(helper, { allowSoftware: true })).toBe(adapter)
  })

  it('asks once and at once for a run that waits for its GPU, whatever was found before', async () => {
    vi.useFakeTimers()
    const software = { info: { architecture: 'swiftshader' } }
    const helper = await realm([null, null, null, null, software, gpu])
    expect(await answer(helper)).toBeNull() // three requests, after which "none" stands
    // No timer is run: no pause and no hold-off.
    for (const found of [null, null, gpu]) expect(await helper.requestGpuAdapter({ again: true })).toBe(found)
    expect(helper.requestAdapter).toHaveBeenCalledTimes(6)
  })

  it('makes a request made again its own, so that one never answered holds no later one', async () => {
    vi.useFakeTimers()
    const helper = await realm([new Promise(() => {}), gpu])
    helper.requestGpuAdapter({ again: true })
    expect(await helper.requestGpuAdapter({ again: true })).toBe(gpu)
    expect(helper.requestAdapter).toHaveBeenCalledTimes(2)
  })

  it('lets the workers of a page that found no adapter ask once', async () => {
    vi.useFakeTimers()
    const page = await realm([null])
    expect(page.workerName('compute')).toBe('compute')
    await answer(page)
    const names = []
    vi.stubGlobal(
      'Worker',
      class {
        constructor(url, { name }) {
          names.push(name)
        }
        postMessage() {}
        terminate() {}
      },
    )
    const client = await import('../computeClient.js')
    client.matchDescriptors(new Float32Array(1), new Float32Array(1)).catch(() => {})
    client.terminateAll()

    const worker = await realm([null], { name: names[0] })
    expect(await answer(worker)).toBeNull()
    expect(worker.requestAdapter).toHaveBeenCalledTimes(1)
  })
})
