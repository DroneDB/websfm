import { describe, it, expect } from 'vitest'
import { watchDeviceRequests } from './deviceWatch.js'

describe('watchDeviceRequests', () => {
  it.each([
    ['given', (label) => Promise.resolve(`device ${label}`), 'device a'],
    ['refused', () => Promise.reject(new Error('no device')), 'no device'],
  ])('says so from a request on, where the device is %s', async (_, answer, got) => {
    class Adapter {
      label = 'a'
      requestDevice() {
        return answer(this.label)
      }
    }
    const asked = watchDeviceRequests(Adapter)
    expect(asked()).toBe(false)
    const request = new Adapter().requestDevice()
    expect(asked()).toBe(true)
    // The adapter answers as without the watch.
    expect(await request.catch((e) => e.message)).toBe(got)
  })

  it('says no where there is no GPU', () => {
    expect(watchDeviceRequests()()).toBe(false)
  })
})
