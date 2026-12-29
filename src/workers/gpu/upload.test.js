import { beforeEach, describe, it, expect, vi } from 'vitest'
import { GPU_UPLOAD_CHUNK_BYTES, uploadProof, writeBufferChunked, writeR8TextureLayerChunked } from './upload.js'
import { UPLOAD_MARKS } from '../../core/vramPlan.js'

beforeEach(() => void vi.stubGlobal('GPUBufferUsage', {}))

// A device that notes the copies of each submit out of the stage, with the bytes the stage held
// then, and holds the marks in `ring`.
function mockDevice() {
  const events = []
  const buffer = ({ size }) => ({ bytes: new Uint8Array(size) })
  let stage = null
  const dev = {
    events,
    ring: null,
    createBuffer: (d) => (d.size === UPLOAD_MARKS * 4 ? (dev.ring = buffer(d)) : (stage = buffer(d))),
    createCommandEncoder: () => {
      const work = []
      return {
        copyBufferToBuffer: (from, at, to, there, n) =>
          work.push(() => {
            if (to === dev.ring) to.bytes.set(from.bytes.subarray(at, at + n), there)
            else events.push({ to, there, size: n, bytes: from.bytes.slice(at, at + n) })
          }),
        copyBufferToTexture: ({ offset, bytesPerRow }, to, [w, rows]) =>
          work.push(() => {
            const row = (y) => Array.from(stage.bytes.subarray(offset + y * bytesPerRow).subarray(0, w))
            events.push({ ...to, rows, bytesPerRow, texels: Array.from({ length: rows }, (_, y) => row(y)).flat() })
          }),
        finish: () => work,
      }
    },
    queue: {
      writeBuffer: (to, at, data, from, size) => to.bytes.set(data.subarray(from, from + size), at),
      submit: (list) => {
        for (const work of list.flat()) work()
        events.push('submit')
      },
    },
  }
  return dev
}

describe('writeBufferChunked', () => {
  it('defaults to 4 MiB slices', () => {
    expect(GPU_UPLOAD_CHUNK_BYTES).toBe(4 * 2 ** 20)
  })

  it('does nothing for an empty buffer', () => {
    const dev = mockDevice()
    expect(writeBufferChunked(dev, 'buf', new Uint8Array(0), 0, 8)).toMatchObject({ count: 0 })
    expect(dev.events).toEqual([])
  })

  it('slices TypedArray subarrays by byte offset and submits after every slice', () => {
    const dev = mockDevice()
    // Backing buffer has a 4-byte prefix and suffix that must not be uploaded.
    const backing = new Float32Array([99, 1, 2, 3, 4, 5, 88])
    const sub = backing.subarray(1, 6) // 5 floats = 20 bytes
    expect(writeBufferChunked(dev, 'buf', sub, 16, 8).count).toBe(3)
    expect(dev.events.map((e) => (e === 'submit' ? e : `${e.there}+${e.size}`))).toEqual([
      '16+8',
      'submit',
      '24+8',
      'submit',
      '32+4',
      'submit',
    ])
    const arrived = dev.events.filter((e) => e !== 'submit').flatMap((e) => Array.from(e.bytes))
    expect(Array.from(new Float32Array(new Uint8Array(arrived).buffer))).toEqual([1, 2, 3, 4, 5])
  })

  it('pads a trailing slice whose byte length is not a multiple of 4', () => {
    const dev = mockDevice()
    expect(writeBufferChunked(dev, 'ibuf', new Uint16Array([7, 8, 9]), 0, 16).count).toBe(1)
    // Not with what the slice before it left there.
    writeBufferChunked(dev, 'buf', new Uint8Array(16).fill(255))
    writeBufferChunked(dev, 'ibuf', new Uint16Array([7, 8, 9]), 0, 16)
    for (const e of [dev.events[0], dev.events[4]]) {
      expect(e).toMatchObject({ to: 'ibuf', there: 0, size: 8 })
      expect(Array.from(new Uint16Array(e.bytes.buffer))).toEqual([7, 8, 9, 0])
    }
  })
})

describe('writeR8TextureLayerChunked', () => {
  it('splits a layer into row bands under chunkBytes and submits each band', () => {
    const dev = mockDevice()
    const w = 5,
      h = 5
    const backing = new Uint8Array(30)
    for (let i = 0; i < 25; i++) backing[2 + i] = i + 1
    const gray = backing.subarray(2, 27)
    // A row takes 256 bytes of the stage: bands of 2, 2, 1 rows.
    expect(writeR8TextureLayerChunked(dev, 'tex', gray, w, h, 3, 600).count).toBe(3)
    const bands = dev.events.filter((e) => e !== 'submit')
    expect(bands.map(({ texture, origin, rows }) => ({ texture, origin, rows }))).toEqual([
      { texture: 'tex', origin: [0, 0, 3], rows: 2 },
      { texture: 'tex', origin: [0, 2, 3], rows: 2 },
      { texture: 'tex', origin: [0, 4, 3], rows: 1 },
    ])
    expect(bands.every((e) => e.bytesPerRow % 256 === 0)).toBe(true)
    expect(bands.flatMap((e) => e.texels)).toEqual(Array.from(gray))
    expect(dev.events.filter((e) => e === 'submit')).toHaveLength(3)
  })

  it('still progresses one row at a time when a single row exceeds chunkBytes', () => {
    const dev = mockDevice()
    expect(writeR8TextureLayerChunked(dev, 'tex', new Uint8Array(12), 6, 2, 0, 4).count).toBe(2)
  })
})

describe('uploadProof', () => {
  it('names the uploads of which a slice did not arrive, wherever their marks stand in the ring', () => {
    const dev = mockDevice()
    const upload = (slices) => writeBufferChunked(dev, 'buf', new Uint8Array(slices * 4), 0, 4)
    upload(UPLOAD_MARKS - 1 - (upload(1).first % UPLOAD_MARKS)) // up to two before the end of the ring
    const marks = [upload(3), upload(0), upload(2)]
    const proof = uploadProof(dev, [...marks, marks[0]])
    expect(proof.bytes).toBe(5 * 4)
    const missing = () => {
      const to = new Uint32Array(6)
      const copyBufferToBuffer = (from, at, _, there, n) =>
        new Uint8Array(to.buffer).set(from.bytes.subarray(at, at + n), there)
      proof.copy({ copyBufferToBuffer }, to, 4)
      return proof.missing(to, 4)
    }
    expect(missing()).toEqual([])
    const slot = 4 * ((marks[0].first + 2) % UPLOAD_MARKS)
    dev.ring.bytes.fill(0, slot, slot + 4)
    expect(missing()).toEqual([marks[0]])
  })
})
