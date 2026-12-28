// The points of a point cloud as the bench reads them, for its digests, checks and
// exports: the arrays the page holds, or, where the cloud's points are only in its octree,
// every point of the octree in the order of its nodes. Plain data in: Node tests this.

import { planExtract, extractPoints } from '../../src/core/lod/extract.js'
import { positionArray } from '../../src/core/lod/streamed.js'

/**
 * → { count, pos, col, nrm, attributes }, or null without a cloud, without its octree's
 * files, or where the octree has more points than one buffer of positions holds.
 * `open(cloud)` → the cloud's octree as a source (core/lod/cloudSource.js), or null.
 */
export async function cloudPoints(cloud, open) {
  if (!cloud) return null
  if (cloud.pos) {
    const { count, pos, col = null, nrm = null, attributes = null } = cloud
    return { count, pos, col, nrm, attributes }
  }
  const source = cloud.lod ? await open(cloud) : null
  if (!source) return null
  try {
    await source.loadAll()
    const plan = planExtract(source.nodes, cloud.lod)
    if (!plan.complete) return null
    const { count, pos, col = null, nrm = null, attributes } = await extractPoints(source, plan, cloud.lod)
    const Pos = positionArray(cloud)
    return { count, pos: pos instanceof Pos ? pos : Pos.from(pos), col, nrm, attributes }
  } finally {
    source.close()
  }
}
