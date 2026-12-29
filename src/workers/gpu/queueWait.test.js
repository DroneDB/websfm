import { afterEach, describe, expect, it, vi } from 'vitest'
import { queueWait } from './queueWait.js'

describe('the wait of a browser for finished work', () => {
  afterEach(() => void vi.restoreAllMocks())

  // The last: another program had the GPU while it was measured, and it is kept for the device.
  it.each([
    ['too short to count', 0.2, 0],
    ['the timer of Firefox', 100, 100],
    ['longer than any browser waits', 900, 200],
  ])('is taken off the time of the work: %s', async (_, measuredMs, waitMs) => {
    let clock = 0
    vi.spyOn(performance, 'now').mockImplementation(() => clock)
    const device = { queue: { onSubmittedWorkDone: async () => void (clock += measuredMs) } }
    const wait = await queueWait(device)
    expect(wait.waitMs).toBe(waitMs)
    expect(wait.measuredMs).toBeCloseTo(measuredMs)
  })
})
