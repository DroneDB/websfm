// The disk that the frozen inputs of a set take, estimated before they are made. Apart from
// inputs.mjs, which the runner imports: this reads the app's own sizes (src/).

import { qualityToMaxDim } from '../../../src/core/dense/depthMap.js'
import { upstreamOf } from './inputs.mjs'

// Bytes of one depth map per working pixel: depth, cost, normals (4 each) and colour (3).
const DEPTH_BYTES_PER_PIXEL = 15
// Rough shares, above what drone blocks show: features and matches of a photo, the dense
// cloud with its octree as a share of the depth maps, the rasters and meshes of a photo.
const FEATURE_BYTES = 3e6
const CLOUD_SHARE = 0.5
const PRODUCT_BYTES = 6e6

/**
 * The disk that the inputs of a set take, from above. `photos`: { files, bytes, width,
 * height }; `stages`: those that get an input. Every input holds the photos. `peak` counts
 * the run that exports too: its profile, the browser's download and the file saved from it.
 */
export function estimateDisk(photos, stages) {
  const { files, bytes, width, height } = photos
  const long = Math.max(width, height)
  const working = Math.min(long, qualityToMaxDim('medium', long))
  const depth = files * DEPTH_BYTES_PER_PIXEL * working * working * (Math.min(width, height) / long)
  const sizeOf = (stage) => {
    const held = upstreamOf(stage)
    return (
      bytes +
      (held.includes('detect') ? files * FEATURE_BYTES : 0) +
      (held.includes('depth') ? depth : 0) +
      (held.includes('dense') ? depth * CLOUD_SHARE : 0) +
      (held.includes('dem') ? files * PRODUCT_BYTES : 0)
    )
  }
  const sizes = stages.map(sizeOf)
  const published = sizes.reduce((a, b) => a + b, 0)
  return { published, peak: published + 3 * Math.max(0, ...sizes) }
}
