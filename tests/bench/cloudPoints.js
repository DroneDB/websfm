// The points of a point cloud as the bench reads them, for its digests, checks and
// exports: the arrays the page holds, or, where the cloud's points are only in its octree,
// every point of the octree in the order of its nodes. Plain data in: Node tests this.

import { pointArrays, putPoints } from '../../src/core/lod/extract.js'
import { positionArray } from '../../src/core/lod/streamed.js'
import { asFloatNormals } from '../../src/core/dense/octNormals.js'
import { createPointSet } from './digest.js'

// `use` with the cloud's octree as a source (core/lod/cloudSource.js), which `open(cloud)`
// gives, or null where its files cannot be read.
async function withOctree(cloud, open, use) {
  const source = cloud.lod ? await open(cloud) : null
  if (!source)
    throw new Error(`the points of "${cloud.name ?? 'the cloud'}" cannot be read: not in memory, and no octree opens`)
  try {
    await source.loadAll()
    return await use(source)
  } finally {
    source.close()
  }
}

const held = ({ count, pos, col = null, nrm = null, attributes = null }) => ({ count, pos, col, nrm, attributes })

/**
 * The digest of a cloud's points as a set (digest.js): of its arrays, or of one node of its
 * octree at a time, so a cloud of any size takes the memory of a node.
 */
export async function cloudDigest(cloud, open) {
  const set = createPointSet()
  if (cloud.pos) {
    set.add(held(cloud))
    return set.digest()
  }
  const Pos = positionArray(cloud)
  await withOctree(cloud, open, async (source) => {
    for (const node of source.nodes.values()) {
      const { count, pos, col = null, oct = null, attributes } = await source.read(node, { as: 'absolute' })
      set.add({ count, pos: pos instanceof Pos ? pos : Pos.from(pos), col, nrm: asFloatNormals(oct), attributes })
    }
  })
  return set.digest()
}

/**
 * All of it at once: → { count, pos, col, nrm, attributes }, or null without a cloud. Past
 * what one buffer holds the arrays are in shared memory (core/bigArray.js).
 */
export async function cloudPoints(cloud, open) {
  if (!cloud) return null
  if (cloud.pos) return held(cloud)
  return withOctree(cloud, open, async (source) => {
    const nodes = [...source.nodes.values()]
    const count = nodes.reduce((n, node) => n + node.count, 0)
    const points = pointArrays(cloud.lod.layout, count, positionArray(cloud))
    let at = 0
    for (const node of nodes) {
      putPoints(points, await source.read(node, { as: 'absolute' }), at)
      at += node.count
    }
    return points
  })
}
