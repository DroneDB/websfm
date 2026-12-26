import { describe, it, expect, vi } from 'vitest'
import { initAndWarmUp } from './wasmWarmUp.js'

describe('initAndWarmUp', () => {
  it('inits and warms up once, with the first call’s arguments, however many ask at once', async () => {
    const init = vi.fn(async () => 'module'),
      warmUp = vi.fn()
    const ready = initAndWarmUp(init, warmUp)
    expect(init).not.toHaveBeenCalled() // only when that kind of work comes
    expect(await Promise.all([ready(1), ready(2)])).toEqual(['module', 'module'])
    expect(await ready(3)).toBe('module')
    expect(init).toHaveBeenCalledTimes(1)
    expect(warmUp.mock.calls).toEqual([[1]])
  })

  it('goes on when the warm-up fails', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const ready = initAndWarmUp(
      async () => 'module',
      () => {
        throw new Error('out of memory')
      },
    )
    expect(await ready()).toBe('module')
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('out of memory'))
    debug.mockRestore()
  })
})
