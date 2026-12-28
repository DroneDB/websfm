// An octree built in memory, for tests of what reads one.

import { buildLod } from './build.js'
import { typeName } from './nodeCodec.js'
import { openCloudSource } from './cloudSource.js'

/**
 * The octree of `cloud` ({ count, pos, col?, nrm?, attributes? }). `opts`: buildLod's.
 * → { lod, files: { data, hierarchy }, open() → the octree as a source }
 */
export async function memoryOctree({ count, pos, col = null, nrm = null, attributes = {} }, opts = {}) {
  const chunks = new Map(),
    data = []
  let size = 0
  const tmp = {
    async append(name, u8) {
      ;(chunks.get(name) ?? chunks.set(name, []).get(name)).push(u8)
    },
    async size(name) {
      return (chunks.get(name) ?? []).reduce((a, b) => a + b.length, 0)
    },
    async read(name, offset, length) {
      let o = 0
      for (const b of chunks.get(name)) {
        if (offset < o + b.length) return b.subarray(offset - o, offset - o + length)
        o += b.length
      }
      return new Uint8Array(0)
    },
    async remove(name) {
      chunks.delete(name)
    },
  }
  const out = {
    async write(u8) {
      const at = size
      data.push(u8)
      size += u8.length
      return at
    },
  }
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < 3 * count; i++) {
    const k = i % 3
    if (pos[i] < min[k]) min[k] = pos[i]
    if (pos[i] > max[k]) max[k] = pos[i]
  }
  const { hierarchy, ...lod } = await buildLod(
    {
      count,
      bounds: { min, max },
      colour: !!col,
      normals: !!nrm,
      attributes: Object.entries(attributes).map(([name, a]) => ({ name, type: typeName(a) })),
      async *batches() {
        yield { count, pos, col, nrm, attributes }
      },
    },
    tmp,
    out,
    opts,
  )
  const files = { data: new Blob(data), hierarchy: new Blob([hierarchy]) }
  return { lod, files, open: () => openCloudSource(lod, files) }
}
