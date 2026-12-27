// SIFT descriptor space, and the stored encoding of it.
//
// The crate emits classic SIFT: L2-normalised, clamped at 0.2, re-normalised. websfm
// stores and matches **RootSIFT** (Arandjelović & Zisserman 2012, COLMAP's default
// `L1_ROOT`): L1-normalise, then take the element-wise square root. Euclidean distance
// between RootSIFT vectors is the Hellinger kernel between the original histograms,
// which downweights the few dominant gradient bins that make plain SIFT confuse
// similar-looking texture. The result is still unit-L2, so every distance and
// ratio-test path is unchanged.
//
// **Stored as one byte per value**: RootSIFT × 512, rounded, clamped at 255
// (`rootSiftToU8`), COLMAP's own rule, so a COLMAP database round-trips its bytes
// unchanged. 128 B a keypoint instead of 512. RootSIFT values are non-negative and, out
// of the crate's clamped SIFT, at most ~0.29 (PUTI at 4,000 px, 384 k rows: max 0.285,
// none clamped), so the rounding error is 5.6e-4 RMS per value, ~0.3 % of a typical
// nearest-neighbour distance; on adjacent PUTI photos 0.06 % of the ratio-test
// putatives changed. A Uint8Array is always RootSIFT (nothing writes L2 as bytes); a
// Float32Array is a learned detector's. The WASM matcher widens the bytes
// (`descriptorsAsFloat`, ÷ 512, exact in a float): every dot product of two widened rows
// is then a multiple of 2⁻¹⁸ below 2⁶, so it is exact in Float32 whatever the summation
// order. The WebGPU matcher takes integer dot products of the bytes, the same numbers
// × 2¹⁸, so the two agree bit for bit.

/**
 * RootSIFT in place: each `dim`-wide row becomes sqrt(row / L1(row)). SIFT rows are
 * non-negative; an all-zero row stays zero.
 *
 * @param {Float32Array} desc  N×dim, row-major — overwritten
 * @param {number} [dim]
 * @returns {Float32Array} `desc`
 */
export function rootSiftInPlace(desc, dim = 128) {
  for (let o = 0; o + dim <= desc.length; o += dim) {
    let l1 = 0
    for (let j = 0; j < dim; j++) l1 += Math.abs(desc[o + j])
    if (!(l1 > 0)) continue
    const inv = 1 / l1
    for (let j = 0; j < dim; j++) desc[o + j] = Math.sqrt(Math.abs(desc[o + j]) * inv)
  }
  return desc
}

/** The scale of stored uint8 RootSIFT: byte = round(value × 512), clamped at 255. */
export const SIFT_U8_SCALE = 512

/**
 * Descriptors as floats, for the matchers and retrieval: stored uint8 RootSIFT widened
 * (byte ÷ 512) into a new Float32Array; a Float32Array (learned descriptors) passes
 * through. Null stays null.
 *
 * @param {Float32Array|Uint8Array|null} desc
 * @returns {Float32Array|null}
 */
export function descriptorsAsFloat(desc) {
  if (!(desc instanceof Uint8Array)) return desc
  const out = new Float32Array(desc.length)
  const inv = 1 / SIFT_U8_SCALE
  for (let k = 0; k < desc.length; k++) out[k] = desc[k] * inv
  return out
}

/**
 * RootSIFT as COLMAP-style uint8 (× 512, clamped at 255): what detection stores, what
 * guided track extension gets (stores/reconstruction/sparseRun.js) and what a COLMAP
 * database export writes, Math.min(255, Math.round(v · 512)) per value (a negative
 * value, which RootSIFT never has, to 0). Bytes pass through: they are this encoding
 * already. For a Float32Array, v · 512 + 0.5 is exact in a double (a power-of-two scale
 * of a 24-bit value under 2¹⁰), so the truncation is Math.round's result for every
 * non-negative value and NaN (0 either way); ~4× faster, which on a 347-image block was
 * seconds of the page's main thread before SfM started. Other arrays take Math.round.
 *
 * @param {Float32Array|Float64Array|Uint8Array|number[]} d
 * @returns {Uint8Array}
 */
export function rootSiftToU8(d) {
  if (d instanceof Uint8Array) return d
  const u8 = new Uint8Array(d.length)
  if (d instanceof Float32Array) {
    for (let k = 0; k < d.length; k++) {
      const v = d[k] >= 0 ? (d[k] * SIFT_U8_SCALE + 0.5) | 0 : 0
      u8[k] = v > 255 ? 255 : v
    }
  } else for (let k = 0; k < d.length; k++) u8[k] = Math.max(0, Math.min(255, Math.round(d[k] * SIFT_U8_SCALE)))
  return u8
}
