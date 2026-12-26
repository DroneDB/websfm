import init, { detect_sift } from '../../wasm/detection/sift.js'
import { SIFT_TUNING } from '../tuning.js'
import { initAndWarmUp } from '../wasmWarmUp.js'

// SIFT detector wasm wrapper — the classic counterpart of learnedDetect.js. Pure:
// takes an RGBA raster (pixel decoding is the caller's job — OffscreenCanvas in
// the worker) and returns the flat detection buffer straight from the crate. The
// caller parses the STRIDE layout ([x,y,scale,response,angle,d0..d127] per kept
// keypoint, then the two trailing sentinels rawFound/suppressed — see
// crates/sift/src/lib.rs and the parse in workers/compute.worker.js runSift).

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
  detect_sift(warmUpImage(size), size, size, 0.01, 0, 1, SIFT_TUNING.siftSubpixel)
})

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
  // The view's own bytes: a subarray (or a Uint8ClampedArray over a larger buffer)
  // starts at its byteOffset, not at the buffer's start.
  const flat = detect_sift(
    new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width,
    height,
    contrastThreshold,
    maxKeypoints,
    maxOrientations,
    subpixel,
  )
  return { flat, ms: performance.now() - t0 }
}
