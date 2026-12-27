import { describe, it, expect, vi } from 'vitest'
import { beginWarmUp, initAndWarmUp } from './wasmWarmUp.js'

describe('initAndWarmUp', () => {
  const failingWith = (error) =>
    initAndWarmUp(
      async () => 'module',
      () => {
        throw error
      },
    )

  it('inits and warms up once, however many ask at once', async () => {
    const init = vi.fn(async () => 'module'),
      warmUp = vi.fn()
    const ready = initAndWarmUp(init, warmUp)
    expect(init).not.toHaveBeenCalled() // only when that kind of work comes
    vi.useFakeTimers()
    expect(await Promise.all([ready(), ready()])).toEqual(['module', 'module']) // on no timer
    vi.useRealTimers()
    expect(await ready()).toBe('module')
    expect(init).toHaveBeenCalledTimes(1)
    expect(warmUp).toHaveBeenCalledTimes(1)
  })

  it('passes a trap on, and goes on after any other failure', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const trap = new WebAssembly.RuntimeError('unreachable')
    await expect(failingWith(trap)()).rejects.toBe(trap)
    expect(debug).not.toHaveBeenCalled()
    expect(await failingWith(new Error('out of memory'))()).toBe('module')
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('out of memory'))
    debug.mockRestore()
  })
  it('begins before it is needed, and tells a failure to the first real call', async () => {
    const warmUp = vi.fn()
    const ready = initAndWarmUp(async () => 'module', warmUp)
    beginWarmUp(ready)
    await vi.waitFor(() => expect(warmUp).toHaveBeenCalled())
    expect(await ready()).toBe('module')
    expect(warmUp).toHaveBeenCalledOnce()
    const trap = new WebAssembly.RuntimeError('unreachable')
    const broken = failingWith(trap)
    beginWarmUp(broken)
    await expect(broken()).rejects.toBe(trap)
  })
})
