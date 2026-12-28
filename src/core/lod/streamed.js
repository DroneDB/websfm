import { cloudBounds } from '../products/cloudEdit.js'
import { MAX_BUFFER_BYTES } from '../bufferLimit.js'

// A streamed cloud (dev/planning/plan-lod.md ▸ L4): a LAS/LAZ too large to hold in
// memory, imported straight into its level-of-detail octree. It has `lod` and a
// count but no resident points (`pos` null), so a tool that needs every point in
// memory must leave it out, or refuse it with this reason.
export const isStreamed = (c) => isInOctreeOnly(c) && !c.keptInOctree

// A dense cloud whose points are kept in its octree alone though they fit memory: what
// needs them reads them for as long as it runs (the store's withCloudPoints). It is not
// streamed: every tool of a cloud in memory takes it.
export const isKeptInOctree = (c) => isInOctreeOnly(c) && !!c.keptInOctree

// Either of the two: the cloud holds no arrays, and its octree is all it has, so whatever
// keeps the cloud keeps the octree's files with it.
export const isInOctreeOnly = (c) => c?.kind === 'dense' && !c.pos && !!c.lod

// Whether a dense cloud's points can be had as arrays: it holds them, or they are read for
// as long as a run takes them. What the tools that need every point take.
export const hasPoints = (c) => !!c?.pos || isKeptInOctree(c)

// A cloud past 178 M points (its positions in shared memory, core/bigArray.js) cannot be
// drawn whole: the GPU copy would be one Float32 buffer over the browser's 2 GiB. It is
// drawn through its octree only, and not at all until the octree is built.
export const tooLargeToDrawWhole = (c) => c.kind === 'dense' && 12 * (c.count ?? 0) > MAX_BUFFER_BYTES

// Whether a cloud has a normal a point, in memory or in its octree.
export const hasNormals = (c) => c?.nrm?.length >= 3 * c?.count || (isKeptInOctree(c) && !!c.lod.layout?.normals)

export const streamedRefusal = (c, tool) =>
  `${tool}: "${c?.name ?? 'cloud'}" is streamed from its octree ` +
  '(too large to hold in memory), and this tool needs all of its points in memory'

// The type of a cloud's positions in memory: an imported survey keeps its projected
// coordinates exact, a computed cloud is Float32 around its own origin. What reads a
// cloud from its octree gives the same type as the cloud it was built from.
export const positionArray = (c) => (c?.imported ? Float64Array : Float32Array)

// A cloud's box as cloudEdit.js `cloudBounds` gives it ({ minX, …, maxZ }), from its
// points or, for a streamed cloud, from its octree.
export function anyCloudBounds(c) {
  if (c?.pos) return cloudBounds(c)
  const b = c?.lod?.bounds
  if (!b) return null
  return { minX: b.min[0], minY: b.min[1], minZ: b.min[2], maxX: b.max[0], maxY: b.max[1], maxZ: b.max[2] }
}

// A streamed SOURCE of Align to Reference is aligned on a sample of this many points
// spread over it (ICP draws its correspondences from them); every point then moves.
export const STREAMED_ICP_SAMPLE_POINTS = 2_000_000
