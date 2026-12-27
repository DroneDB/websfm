import { describe, it, expect, afterEach } from 'vitest'
import {
  readDepthFiles,
  readDepthOnly,
  readDepthCostMap,
  readDepthCrop,
  cropMapPlanes,
  setReadLimits,
} from './depthFileReader.js'
import { transferList } from '../bigArray.js'
import { serializeDepthMap } from './depthMapCodec.js'

const W = 300,
  H = 256 // a 153,608 B depth plane
const map = {
  uuid: 'm',
  name: 'm',
  width: W,
  height: H,
  K: { fx: 1, fy: 1, cx: 0, cy: 0 },
  R: [],
  t: [],
  depth: Float32Array.from({ length: W * H }, (_, i) => (i % 31 ? 1 + (i % 97) / 10 : 0)),
  cost: Float32Array.from({ length: W * H }, (_, i) => (i % 13) / 20),
  rgb: Uint8Array.from({ length: 3 * W * H }, (_, i) => i % 251),
  normals: Int16Array.from({ length: 2 * W * H }, (_, i) => (i * 97) % 32767),
}
const { meta, buffers } = serializeDepthMap(map)
const files = Object.fromEntries(Object.entries(buffers).map(([k, b]) => [k, new Blob([b])]))
const entry = { ...meta, name: 'm', files }
const planes = ['depth', 'cost', 'rgb', 'normals']

describe('reading stored planes', () => {
  afterEach(() => setReadLimits())

  // Read and decoded a chunk of whole rows at a time: every value where it was, whatever
  // the chunk size, also when the last chunk is short.
  it.each([1, 700, 4096, 100_000])('chunks of %i B give the planes of one read', async (chunkBytes) => {
    const whole = await readDepthFiles(entry)
    setReadLimits({ chunkBytes })
    const inChunks = await readDepthFiles(entry)
    for (const k of planes) expect(inChunks[k]).toEqual(whole[k])
    expect(whole.rgb).toEqual(map.rgb)
    expect(whole.depth.filter((d) => !d).length).toBe(map.depth.filter((d) => !d).length)
  })

  it('refuses a plane that is missing or of the wrong size, never a partial map', async () => {
    const broken = [
      { depth: null },
      { rgb: new Blob([new Uint8Array(4)]) },
      { cost: files.cost.slice(0, W) },
      { nrm: new Blob([new Uint8Array(12)]) }, // normals are optional, a wrong size is not
    ]
    for (const change of broken)
      await expect(readDepthFiles({ ...entry, files: { ...files, ...change } })).rejects.toThrow(/Corrupt depth map m/)
    await expect(readDepthFiles({ ...entry, width: 0 })).rejects.toThrow(/Corrupt/)
    expect((await readDepthFiles({ ...entry, files: { ...files, nrm: null } })).normals).toBeNull()
  })

  // `local`: a large plane read for this worker alone goes into WebAssembly memory, outside
  // the tab's buffer pool (core/bigArray.js), and every reader views it as a plain read.
  const isWasm = (a) => !(a.buffer instanceof SharedArrayBuffer) && transferList([a]).length === 0
  it('each reader gives the planes a plain read gives, a local one in wasm memory', async () => {
    setReadLimits({ chunkBytes: 4096, localMin: 0 })
    for (const [read, keys] of [
      [(o) => readDepthFiles(entry, o), planes],
      [(o) => readDepthOnly(entry, o), ['depth']],
      [(o) => readDepthCostMap(entry, o), ['depth', 'cost']],
      [(o) => readDepthCrop(entry, [10, 200, 3, 250], o), planes],
    ]) {
      const a = await read({ local: true }),
        b = await read({ local: false })
      for (const k of keys) {
        expect(isWasm(a[k])).toBe(true)
        expect(isWasm(b[k])).toBe(false)
        expect(a[k].constructor).toBe(b[k].constructor)
        expect([...a[k]]).toEqual([...b[k]])
      }
    }
  })

  it('a box of a plane is that box of the whole map', async () => {
    const whole = await readDepthFiles(entry)
    const crop = await readDepthCrop(entry, [10, 200, 3, 250])
    const cut = cropMapPlanes(whole, [10, 200, 3, 250])
    for (const k of planes) expect([...crop[k]]).toEqual([...cut[k]])
    expect(crop.crop).toEqual(cut.crop)
  })
})
