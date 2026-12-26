// What the sensor does to the light that reaches it: the blur of the optics and pixel, then
// shot and read noise, then the sRGB file values.

import { pixelNormalAt, seedOf } from './random.mjs'
import { toSrgb8 } from './render.mjs'

/** The seed of the noise of one photo of a survey. */
export const noiseSeed = (survey, photo) => seedOf(`${survey}/${photo}`)

function gaussian(sigma) {
  if (!(sigma > 0)) return { radius: 0, weights: [1] }
  const radius = Math.ceil(3 * sigma)
  const weights = Array.from({ length: 2 * radius + 1 }, (_, i) => Math.exp(-((i - radius) ** 2) / (2 * sigma ** 2)))
  const sum = weights.reduce((a, b) => a + b, 0)
  return { radius, weights: weights.map((w) => w / sum) }
}

/**
 * Rows [y0, y1) of the file: `colour` (linear RGB, the whole photo) blurred with `sigma`
 * px, given noise of variance `shot`·signal + `read`² and encoded into `out`. The noise of a
 * pixel depends on `seed` and its place alone.
 */
export function finishBand(colour, width, height, { sigma, noise, seed }, y0, y1, out) {
  const { radius, weights } = gaussian(sigma)
  const top = Math.max(0, y0 - radius),
    bottom = Math.min(height, y1 + radius)
  const rows = new Float64Array((bottom - top) * width * 3)
  for (let y = top; y < bottom; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 3; c++) {
        let sum = 0
        for (let k = -radius; k <= radius; k++) {
          const xx = Math.min(width - 1, Math.max(0, x + k))
          sum += weights[k + radius] * colour[(y * width + xx) * 3 + c]
        }
        rows[((y - top) * width + x) * 3 + c] = sum
      }
  for (let y = y0; y < y1; y++)
    for (let x = 0; x < width; x++)
      for (let c = 0; c < 3; c++) {
        let value = 0
        for (let k = -radius; k <= radius; k++) {
          const yy = Math.min(height - 1, Math.max(0, y + k))
          value += weights[k + radius] * rows[((yy - top) * width + x) * 3 + c]
        }
        const at = (y * width + x) * 3 + c
        if (noise) value += Math.sqrt(noise.shot * Math.max(0, value) + noise.read ** 2) * pixelNormalAt(seed, at)
        out[at] = toSrgb8(value)
      }
}
