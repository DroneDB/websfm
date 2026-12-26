import { describe, it, expect } from 'vitest'
import { adapterFields, isSoftwareAdapter } from './softwareAdapter.js'

describe('isSoftwareAdapter', () => {
  it.each([
    [{ vendor: 'google', architecture: 'swiftshader' }],
    [{ vendor: 'mesa', description: 'llvmpipe (LLVM 19.1.1, 256 bits)' }],
    [{ device: 'Lavapipe' }],
    [{ description: 'softpipe' }],
    [{ vendor: 'microsoft', description: 'Microsoft Basic Render Driver' }],
    [{ device: 'WARP' }],
  ])('reads a software renderer in any field: %o', (info) => {
    expect(isSoftwareAdapter(info)).toBe(true)
  })

  it.each([
    [{ vendor: 'nvidia', architecture: 'blackwell' }],
    [{ vendor: 'intel', description: 'Intel(R) Arc(TM) Graphics' }],
    [{ vendor: 'amd', description: 'Warpgate 9000' }],
    [{}],
    [null],
  ])('takes a hardware or unnamed adapter as not software: %o', (info) => {
    expect(isSoftwareAdapter(info)).toBe(false)
  })

  it('reads the getters of a GPUAdapterInfo, which are not own properties', () => {
    class Info {
      get vendor() {
        return 'google'
      }
      get architecture() {
        return 'swiftshader'
      }
    }
    expect(adapterFields(new Info())).toEqual({ vendor: 'google', architecture: 'swiftshader' })
  })
})
