import { describe, it, expect, beforeAll, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { initSync, detect_sift, Detection } from '../../wasm/detection/sift.js'
import { detectSift, detectSiftSelected } from './sift.js'

beforeAll(() => {
  initSync({ module: readFileSync(fileURLToPath(new URL('../../wasm/detection/sift_bg.wasm', import.meta.url))) })
})

// Smoothed value noise: blobs SIFT finds, the same on every run.
function texture(w, h) {
  const rgba = new Uint8ClampedArray(w * h * 4)
  const hash = (x, y) => (((x * 374761393 + y * 668265263) ^ (x * 1274126177)) >>> 0) % 256
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const gx = x / 8,
        gy = y / 8,
        x0 = Math.floor(gx),
        y0 = Math.floor(gy),
        tx = gx - x0,
        ty = gy - y0
      const v =
        hash(x0, y0) * (1 - tx) * (1 - ty) +
        hash(x0 + 1, y0) * tx * (1 - ty) +
        hash(x0, y0 + 1) * (1 - tx) * ty +
        hash(x0 + 1, y0 + 1) * tx * ty
      rgba.set([v, v, v, 255], (y * w + x) * 4)
    }
  return rgba
}

// Value noise at three sizes, in integers and halves only: keypoints from fine detail up to
// blobs that only the coarsest octaves find.
function multiScaleTexture(w, h) {
  const rgba = new Uint8ClampedArray(w * h * 4)
  const hash = (x, y) => Math.imul((Math.imul(x, 374761393) + Math.imul(y, 668265263)) ^ x, 1274126177) >>> 24
  const noise = (x, y, cell) => {
    const x0 = Math.floor(x / cell),
      y0 = Math.floor(y / cell),
      tx = x / cell - x0,
      ty = y / cell - y0
    const top = hash(x0, y0) * (1 - tx) + hash(x0 + 1, y0) * tx
    const bottom = hash(x0, y0 + 1) * (1 - tx) + hash(x0 + 1, y0 + 1) * tx
    return top * (1 - ty) + bottom * ty
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const v = Math.floor((noise(x, y, 6) + noise(x, y, 24) + 2 * noise(x, y, 64)) / 4)
      rgba.set([v, v, v, 255], (y * w + x) * 4)
    }
  return rgba
}

describe('detectSift', () => {
  // First in the file: the direct call runs before the module's warm-up has.
  it('gives the detector’s own output, warm-up or not', async () => {
    const w = 96,
      h = 80,
      img = texture(w, h)
    const debug = vi.spyOn(console, 'debug')
    const bare = detect_sift(new Uint8Array(img.buffer), w, h, 0.01, 200, 1, true)
    const { flat } = await detectSift(img, w, h, { maxKeypoints: 200, subpixel: true })
    expect(Array.from(flat)).toEqual(Array.from(bare))
    expect(debug).not.toHaveBeenCalled() // no warm-up failure was reported
    debug.mockRestore()
  })

  // detect_sift and the two-step calls share their code, so comparing them cannot show an
  // error in both. The hash is of this call's output (keypoints and descriptors, two
  // orientations) from the module that still described every keypoint while it detected.
  // A change that is meant to alter SIFT's results replaces it.
  it('gives the recorded keypoints and descriptors in every octave', async () => {
    const w = 320,
      h = 256
    const { flat } = await detectSift(multiScaleTexture(w, h), w, h, {
      maxKeypoints: 0,
      maxOrientations: 2,
      subpixel: true,
    })
    const hash = createHash('sha256').update(new Uint8Array(flat.buffer, flat.byteOffset, flat.byteLength))
    expect(hash.digest('hex')).toBe('ff48ca26c2443f28d7825c7f884d791ac0e04c72d4c21d8116ced4adee6695c1')
  })

  it('reads a view at its byteOffset, as a copy of it', async () => {
    const w = 96,
      h = 80,
      img = texture(w, h)
    const own = await detectSift(img, w, h, { maxKeypoints: 200 })
    expect(own.flat.length).toBeGreaterThan(2 * 133) // keypoints found, not just the sentinels
    // The same pixels behind other bytes in a larger buffer.
    const big = new Uint8ClampedArray(img.length + 4096).fill(77)
    big.set(img, 4096)
    const view = await detectSift(big.subarray(4096), w, h, { maxKeypoints: 200 })
    expect(Array.from(view.flat)).toEqual(Array.from(own.flat))
  })

  it.each([
    { name: 'some, out of order', choose: () => [7, 2, 20, 0] },
    { name: 'none', choose: () => [] },
    {
      name: 'an error in the choice',
      error: 'cancelled',
      choose: () => {
        throw new Error('cancelled')
      },
    },
  ])('describes the chosen keypoints and releases the rest: $name', async ({ choose, error }) => {
    const w = 96,
      h = 80,
      img = texture(w, h)
    const full = (await detectSift(img, w, h, { maxKeypoints: 0 })).flat
    expect((full.length - 2) / 133).toBeGreaterThan(20)
    const free = vi.spyOn(Detection.prototype, 'free')
    let indices
    const run = detectSiftSelected(img, w, h, {}, () => (indices = choose()))
    if (error) await expect(run).rejects.toThrow(error)
    else {
      const { descriptors } = await run
      const rows = indices.flatMap((i) => Array.from(full.subarray(i * 133 + 5, (i + 1) * 133)))
      expect(Array.from(descriptors)).toEqual(rows)
    }
    expect(free).toHaveBeenCalledTimes(1)
    free.mockRestore()
  })
})
