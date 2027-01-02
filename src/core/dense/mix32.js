// murmur3's 32-bit finalizer: a bijective avalanche mix of an int32 (→ uint32). The
// voxel accumulator's index, the isolated-cell test and the fusion cell-count estimate
// hash with it.
export function mix32(h) {
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}
