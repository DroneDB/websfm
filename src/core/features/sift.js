import init, { detect, detect_sift } from '../../wasm/detection/sift.js'
import { SIFT_TUNING } from '../tuning.js'
import { beginWarmUp, initAndWarmUp } from '../wasmWarmUp.js'

// SIFT detector wasm wrapper — the classic counterpart of learnedDetect.js. Pure:
// takes an RGBA raster (pixel decoding is the caller's job — OffscreenCanvas in
// the worker). Two forms: detectSift returns the crate's flat detection buffer
// ([x,y,scale,response,angle,d0..d127] per kept keypoint, then the two trailing
// sentinels rawFound/suppressed — see crates/sift/src/lib.rs); detectSiftSelected
// lets the caller choose from the keypoints before their descriptors are computed.

// Must match the crate: values per keypoint without its descriptor, and per descriptor.
export const SIFT_POINT_STRIDE = 5
export const SIFT_DESC_LEN = 128

// The warm-up's image: smooth noise, the same everywhere, with enough keypoints that every
// part of the detector runs.
function warmUpImage(size, cell = 6) {
  const rgba = new Uint8Array(size * size * 4)
  const hash = (x, y) => Math.imul((Math.imul(x, 374761393) + Math.imul(y, 668265263)) ^ x, 1274126177) >>> 24
  const mix = (a, b, t) => a + (b - a) * t
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x / cell),
        y0 = Math.floor(y / cell),
        tx = x / cell - x0
      const top = mix(hash(x0, y0), hash(x0 + 1, y0), tx),
        bottom = mix(hash(x0, y0 + 1), hash(x0 + 1, y0 + 1), tx)
      const v = mix(top, bottom, y / cell - y0)
      rgba.set([v, v, v, 255], (y * size + x) * 4)
    }
  return rgba
}

// Lazily initialize and warm up (core/wasmWarmUp.js) the SIFT WASM module exactly once.
const ensureWasm = initAndWarmUp(init, () => {
  const size = 128
  describeSelected([warmUpImage(size), size, size, 0.01, 1, SIFT_TUNING.siftSubpixel], (points) =>
    Array.from({ length: (points.length - 2) / SIFT_POINT_STRIDE }, (_, i) => i),
  )
})

export const beginSift = () => beginWarmUp(ensureWasm)

// The crate's two calls, and the release of what it keeps between them.
function describeSelected(args, choose) {
  const found = detect(...args)
  let trapped = false
  try {
    const points = found.points()
    const descriptors = found.describe(Uint32Array.from(choose(points)))
    return { points, descriptors }
  } catch (err) {
    trapped = err instanceof WebAssembly.RuntimeError
    throw err
  } finally {
    // After a trap the instance is unusable and the worker is replaced (compute.worker.js);
    // free() would throw its own error over the trap.
    if (!trapped) found.free()
  }
}

// The view's own bytes: a subarray (or a Uint8ClampedArray over a larger buffer)
// starts at its byteOffset, not at the buffer's start.
const bytesOf = (data) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength)

/**
 * Run SIFT detection on an RGBA raster.
 *
 * @param {Uint8ClampedArray|Uint8Array} data - RGBA pixels, width*height*4
 * @param {number} width
 * @param {number} height
 * @param {object} options
 * @param {number} [options.contrastThreshold]
 * @param {number} [options.maxKeypoints]
 * @param {number} [options.maxOrientations] - keypoints per extremum (1 = dominant
 *   orientation only; 2 = COLMAP's default). See crates/sift `detect_sift`.
 * @param {boolean} [options.subpixel] - describe each keypoint at its sub-pixel position
 *   (default tuning.js siftSubpixel); off: on the whole pixel, the older detector.
 * @returns {Promise<{ flat: Float32Array, ms: number }>}
 */
export async function detectSift(data, width, height, options = {}) {
  const {
    contrastThreshold = 0.01,
    maxKeypoints = 5000,
    maxOrientations = 1,
    subpixel = SIFT_TUNING.siftSubpixel,
  } = options
  await ensureWasm()
  const t0 = performance.now()
  const flat = detect_sift(bytesOf(data), width, height, contrastThreshold, maxKeypoints, maxOrientations, subpixel)
  return { flat, ms: performance.now() - t0 }
}

/**
 * As detectSift with no cap, but the caller chooses: `choose` gets every keypoint without
 * its descriptor (SIFT_POINT_STRIDE values each, in detectSift's order, then rawFound and
 * suppressed) and returns the indices it keeps. Only those are described.
 *
 * @param {Uint8ClampedArray|Uint8Array} data - RGBA pixels, width*height*4
 * @param {number} width
 * @param {number} height
 * @param {{ contrastThreshold?: number, maxOrientations?: number, subpixel?: boolean }} options
 * @param {(points: Float32Array) => ArrayLike<number>} choose - synchronous
 * @returns {Promise<{ points: Float32Array, descriptors: Float32Array, ms: number }>}
 *   `descriptors`: SIFT_DESC_LEN values per chosen index, in the order `choose` gave.
 */
export async function detectSiftSelected(data, width, height, options, choose) {
  const { contrastThreshold = 0.01, maxOrientations = 1, subpixel = SIFT_TUNING.siftSubpixel } = options
  await ensureWasm()
  const t0 = performance.now()
  const args = [bytesOf(data), width, height, contrastThreshold, maxOrientations, subpixel]
  const { points, descriptors } = describeSelected(args, choose)
  return { points, descriptors, ms: performance.now() - t0 }
}
