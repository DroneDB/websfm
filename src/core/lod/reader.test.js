import { describe, it, expect } from 'vitest'
import { openLodReader } from './reader.js'
import { encodeNode } from './nodeCodec.js'

const layout = { offset: [0, 0, 0], scale: [1, 1, 1], colour: false, normals: false, attributes: [] }

// A data file of nodes: each name's points at its place in it, `_` a stretch no read asks for.
function dataFile(parts) {
  const bytes = [],
    nodes = {}
  let offset = 0
  for (const [name, count] of parts) {
    const pos = Float64Array.from({ length: 3 * count }, (_, i) => (i + name.charCodeAt(0)) % 997)
    const own = encodeNode({ pos }, [...Array(count).keys()], layout)
    bytes.push(own)
    nodes[name] = { name, offset, length: own.length, count }
    offset += own.length
  }
  return { blob: new Blob(bytes), nodes }
}

describe('reading many nodes of an octree', () => {
  // 12 bytes a point: a, b and c are 120 B each, d is 480 B.
  const { blob, nodes } = dataFile([
    ['a', 10],
    ['b', 10],
    ['_', 5],
    ['c', 10],
    ['d', 40],
  ])
  const empty = { name: 'e', offset: 0, length: 0, count: 0 }

  it.each([
    ['nodes that lie together, in one read', ['a', 'b'], 1000, [240]],
    ['in two where a gap parts them', ['a', 'b', 'c'], 1000, [240, 120]],
    ['in the order of the file, whatever the order asked', ['b', 'c', 'a'], 1000, [240, 120]],
    ['with an empty node at the start of the file', ['e', 'a', 'b'], 1000, [240]],
    ['no more than a piece in a read', ['a', 'b', 'c', 'd'], 200, [120, 120, 120, 480]],
    ['a node larger than the piece alone', ['c', 'd'], 200, [120, 480]],
  ])('reads %s, each node as a read of it alone', async (_, names, pieceBytes, sizes) => {
    const read = []
    const data = { size: blob.size, slice: (a, b) => (read.push(b - a), blob.slice(a, b)) }
    const reader = await openLodReader({ layout }, { data, hierarchy: new Blob([]) })
    const list = names.map((n) => (n === 'e' ? empty : nodes[n]))
    const got = new Map()
    await reader.readEach(list, { pieceBytes }, (node, points) => got.set(node.name, points))
    expect(read).toEqual(sizes)
    expect(got.size).toBe(list.length)
    for (const node of list) expect(got.get(node.name)).toEqual(await reader.read(node))
  })
})
