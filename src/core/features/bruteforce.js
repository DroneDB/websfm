import init, { match_descriptors } from '../../wasm/matching/matching.js'
import { descriptorsAsFloat } from './siftDescriptors.js'
import { beginWarmUp, initAndWarmUp } from '../wasmWarmUp.js'

// The warm-up (core/wasmWarmUp.js): 256 made-up byte descriptors against a slightly changed
// copy of them, so that there are matches to keep and to cross-check. Widened as stored ones
// are, they take the matcher's integer path, the one SIFT takes.
const ensureWasm = initAndWarmUp(init, () => {
  const dim = 128
  const a = new Uint8Array(256 * dim)
  for (let i = 0; i < a.length; i++) a[i] = Math.imul(i + 1, 2654435761) >>> 24
  const b = a.map((v, i) => Math.min(255, v + (i % 7)))
  match_descriptors(descriptorsAsFloat(a), descriptorsAsFloat(b), dim, 0.8, true)
})
export const beginMatcher = () => beginWarmUp(ensureWasm)

/**
 * Brute-force descriptor matching with Lowe's ratio test.
 *
 * @param {Float32Array|Uint8Array} descA - N_a × dim descriptors (flat, row-major); stored
 *   uint8 RootSIFT is widened here (core/features/siftDescriptors.js descriptorsAsFloat),
 *   so either side may be either encoding
 * @param {Float32Array|Uint8Array} descB - N_b × dim descriptors (flat, row-major)
 * @param {object} options
 * @param {number} [options.dim=128] - descriptor width (128 SIFT, 256 SuperPoint).
 *   Wrong dim mis-slices the buffer into 2× phantom rows whose indices overflow the
 *   keypoint arrays downstream (the `reading 'x'` crash in verify).
 * @returns {Promise<{ matches: Array<{ia,ib,dist}>, count: number, ms: number }>} `ms`: the
 *   time of this match alone, without the start of the WASM module
 */
export async function matchDescriptors(descA, descB, options = {}) {
  const { ratioThreshold = 0.75, crossCheck = false, dim = 128 } = options
  await ensureWasm()
  const started = performance.now()
  const raw = match_descriptors(descriptorsAsFloat(descA), descriptorsAsFloat(descB), dim, ratioThreshold, crossCheck)
  const count = raw.length / 3
  const matches = []
  for (let i = 0; i < count; i++) {
    matches.push({ ia: raw[i * 3], ib: raw[i * 3 + 1], dist: raw[i * 3 + 2] })
  }
  return { matches, count, ms: performance.now() - started }
}
