import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeWrites } from './fakeWrites.testutil.js'
import { UPLOAD_MARKS } from '../../core/vramPlan.js'

// A device that plays what a view leaves behind: its colours are all the number of the view,
// and what one submit does is done together or (`cancel(n)`: the submit after n more) not at all.
// `shared`: the memory (fakeWrites.testutil.js); nothing is under way when the CPU writes, as each
// view is waited for. A new buffer has the bytes of a destroyed one of its size.
function fakeDevice(shared = true) {
  let cancelled = null
  let live = 0 // the bytes of the buffers not destroyed
  const free = new Map() // size → the bytes of the destroyed buffers, the first one first
  const submit = (list) => {
    if (cancelled !== null && cancelled-- === 0) return void (cancelled = null)
    for (const work of list.flat()) work()
  }
  const writes = fakeWrites({ shared, submit: (work) => submit([work]) })
  const buffer = ({ size }) => ({
    bytes: free.get(size)?.shift() ?? new ArrayBuffer(size),
    async mapAsync() {},
    getMappedRange() {
      return this.bytes
    },
    unmap() {},
    destroy() {
      live -= size
      free.set(size, [...(free.get(size) ?? []), this.bytes])
    },
  })
  const pass = new Proxy({}, { get: () => () => {} })
  const copy = (from, at, to, there, n) => new Uint8Array(to.bytes).set(new Uint8Array(from.bytes, at, n), there)
  const uniforms = []
  return {
    limits: { maxBufferSize: 2 ** 30, maxTextureDimension2D: 8192 },
    live: () => live,
    cancel: (after = 0) => (cancelled = after),
    createShaderModule: () => ({}),
    createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
    createBindGroup: ({ entries }) => uniforms.unshift(entries[0].resource.buffer),
    createBuffer: (d) => ((live += d.size), buffer(d)),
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
      writeBuffer: (to, at, data, from = 0, size = data.byteLength - from) => {
        const bytes = new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + from, size)
        writes.write(to, () => new Uint8Array(to.bytes).set(bytes, at))
      },
      submit,
    },
  }
}

let device
vi.mock('./device.js', () => ({ ensureDevice: async () => ({ device, info: {} }) }))

describe('the z-buffers of a mesh on the GPU', () => {
  beforeEach(() => {
    device = fakeDevice()
    const flags = new Proxy({}, { get: () => 1 })
    vi.stubGlobal('GPUBufferUsage', flags)
    vi.stubGlobal('GPUTextureUsage', flags)
    vi.stubGlobal('GPUMapMode', flags)
  })

  const cam = { r: Array(9).fill(0), t: [0, 0, 0], K: { fx: 1, fy: 1, cx: 0, cy: 0 } }
  const mesh = async () => {
    const { createTextureDepthGpu } = await import('./textureDepthGpu.js')
    const gpu = await createTextureDepthGpu(new Float64Array(9), new Uint32Array(3))
    const view = (height = 1) => gpu.render(cam, { width: 4, height, x0: 0, y0: 0, scale: 1 }, 0.1)
    return { gpu, view }
  }

  it('gives no view for another one that the driver left out', async () => {
    const { view } = await mesh()
    const [first] = await view()
    device.cancel()
    await expect(view()).rejects.toThrow(/left out a view/)
    expect([...(await view())]).toEqual(Array(4).fill(first + 2))
  })

  it('gives no view of the mesh before for one that the driver left out', async () => {
    const before = await mesh()
    await before.view()
    await before.view()
    before.gpu.destroy()
    expect(device.live()).toBe(4 * UPLOAD_MARKS) // the device's
    // Its second view reads into the memory of the other mesh's second one.
    const next = await mesh()
    await next.view(2)
    device.cancel()
    await expect(next.view()).rejects.toThrow(/left out a view/)
  })

  it.each([
    [true, 0],
    [true, 1],
    [false, 0],
    [false, 1],
    [false, 2],
    [false, 3],
  ])('gives no view of a mesh whose upload was left out: memory shared %s, submit %i', async (shared, submit) => {
    device = fakeDevice(shared)
    device.cancel(submit)
    const { view } = await mesh()
    await expect(view()).rejects.toThrow(/left out a view/)
    await expect(view()).rejects.toThrow(/left out a view/)
  })
})
