// Read an octree's nodes from its two files (plan-lod ▸ L3), any Blob: an OPFS
// File, a picked-folder File, or a Blob in tests. Only the hierarchy is read whole;
// a node is one slice of the data file.

import { decodeHierarchy, childrenOf } from './hierarchy.js'
import { decodeNode } from './nodeCodec.js'
import { nodeCube } from './octree.js'

// The most of the data file that one read of many nodes takes (readEach), unless one node
// alone is larger.
export const READ_PIECE_BYTES = 16 * 2 ** 20

/**
 * lod: the cloud's octree metadata (root, layout, spacing). → { nodes: Map keyString
 * → { key, count, offset, length }, root node, children(node), cube(node),
 * spacing(node), read(node, { as }) → decoded points }
 */
export async function openLodReader(lod, { data, hierarchy }) {
  const nodes = decodeHierarchy(new Uint8Array(await hierarchy.arrayBuffer()), { dataSize: data.size })
  return {
    nodes,
    root: nodes.get('0-0-0-0') ?? null,
    children: (node) => childrenOf(nodes, node.key),
    cube: (node) => nodeCube(lod.root, node.key),
    spacing: (node) => lod.spacing / 2 ** node.key[0],
    async read(node, { as = 'render' } = {}) {
      const bytes = node.length
        ? new Uint8Array(await data.slice(node.offset, node.offset + node.length).arrayBuffer())
        : new Uint8Array(0)
      return decodeNode(bytes, node.count, lod.layout, { as })
    },
    // Many nodes, those that lie together in the data file in one read: a read of a blob
    // is a round trip to the browser's storage, and an octree has thousands of nodes.
    // `take(node, points)` as each is decoded, in the order of the file.
    async readEach(list, { as = 'render', pieceBytes = READ_PIECE_BYTES } = {}, take) {
      const sorted = [...list].sort((a, b) => a.offset - b.offset)
      for (let i = 0; i < sorted.length;) {
        const from = sorted[i].offset
        let to = from + sorted[i].length,
          end = i + 1
        while (end < sorted.length && sorted[end].offset === to && to + sorted[end].length - from <= pieceBytes)
          to += sorted[end++].length
        const bytes = new Uint8Array(await data.slice(from, to).arrayBuffer())
        for (; i < end; i++) {
          const { offset, length, count } = sorted[i]
          const own = bytes.subarray(offset - from, offset - from + length)
          take(sorted[i], decodeNode(own, count, lod.layout, { as }))
        }
        bytes.buffer.transfer?.(0)
      }
    },
  }
}
