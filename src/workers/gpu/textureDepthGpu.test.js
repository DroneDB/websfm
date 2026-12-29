import { beforeEach, describe, expect, it, vi } from 'vitest'

// A device that plays what a view leaves behind: its colours are all the number of the view,
// and the commands of one submit are done together, or (`cancel`) not at all.
function fakeDevice() {
  let cancelled = 0
  const buffer = ({ size }) => ({
    bytes: new ArrayBuffer(size),
    async mapAsync() {},
    getMappedRange() {
      return this.bytes
    },
    unmap() {},
    destroy() {},
  })
  const pass = new Proxy({}, { get: () => () => {} })
  const copy = (from, at, to, there, n) => new Uint8Array(to.bytes).set(new Uint8Array(from.bytes, at, n), there)
  const uniforms = []
  return {
    limits: { maxBufferSize: 2 ** 30, maxTextureDimension2D: 8192 },
    cancel: () => cancelled++,
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: ({ entries }) => uniforms.push(entries[0].resource.buffer),
    createBuffer: buffer,
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createCommandEncoder: () => {
      const work = []
      return {
        beginRenderPass: () => pass,
        copyTextureToBuffer: (_, { buffer: to }, [w]) =>
          work.push(() => new Float32Array(to.bytes).fill(new Float32Array(uniforms[0].bytes)[19], 0, w)),
        copyBufferToBuffer: (...o) => work.push(() => copy(...o)),
        finish: () => work,
      }
    },
    queue: {
      writeBuffer: (to, at, data) => new Uint8Array(to.bytes).set(new Uint8Array(data.buffer ?? data), at),
      submit: (list) => {
        if (cancelled && list.flat().length) return void cancelled--
        for (const work of list.flat()) work()
      },
    },
  }
}

let device
vi.mock('./device.js', () => ({ ensureDevice: async () => ({ device, info: {} }) }))
vi.mock('./upload.js', () => ({ writeBufferChunked: () => {} }))

describe('the z-buffers of a mesh on the GPU', () => {
  beforeEach(() => {
    device = fakeDevice()
    const flags = new Proxy({}, { get: () => 1 })
    vi.stubGlobal('GPUBufferUsage', flags)
    vi.stubGlobal('GPUTextureUsage', flags)
    vi.stubGlobal('GPUMapMode', flags)
  })

  it('gives no view for another one that the driver left out', async () => {
    const { createTextureDepthGpu } = await import('./textureDepthGpu.js')
    const gpu = await createTextureDepthGpu(new Float64Array(9), new Uint32Array(3))
    const cam = { r: Array(9).fill(0), t: [0, 0, 0], K: { fx: 1, fy: 1, cx: 0, cy: 0 } }
    const view = () => gpu.render(cam, { width: 4, height: 1, x0: 0, y0: 0, scale: 1 }, 0.1)
    expect([...(await view())]).toEqual([1, 1, 1, 1])
    device.cancel()
    await expect(view()).rejects.toThrow(/left out a view/)
    expect([...(await view())]).toEqual([3, 3, 3, 3])
  })
})
