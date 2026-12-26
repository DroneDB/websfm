import { describe, it, expect, vi } from 'vitest'
import { initAndWarmUp } from './wasmWarmUp.js'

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
    expect(await Promise.all([ready(), ready()])).toEqual(['module', 'module'])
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
})
