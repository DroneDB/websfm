// Casting the photos, their depth maps and the two rasters. Pure: typed arrays in and out,
// one band of rows at a time.

import { idealRay } from './camera.mjs'
import { texelAt } from './textures.mjs'

export const NODATA = -9999

// sRGB transfer function, both ways.
export const toLinear = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
})
export const toSrgb8 = (l) => {
  const c = l <= 0 ? 0 : l >= 1 ? 1 : l
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055))
}

// Bilinear colour of a hit, in linear light, into `out`. A texture coordinate has its
// origin at the bottom left of the page.
function sample(scene, i, u, v, out) {
  const { uv } = scene
  const k = i * 6
  const s = uv[k] + u * (uv[k + 2] - uv[k]) + v * (uv[k + 4] - uv[k])
  const t = uv[k + 1] + u * (uv[k + 3] - uv[k + 1]) + v * (uv[k + 5] - uv[k + 1])
  const page = scene.pages[scene.page[i]]
  if (!page) throw new Error(`texture page ${scene.page[i]} was not loaded`)
  const { width, height, data } = page
  const x = Math.min(width - 1, Math.max(0, s * width - 0.5)),
    y = Math.min(height - 1, Math.max(0, (1 - t) * height - 0.5))
  const x0 = Math.floor(x),
    y0 = Math.floor(y),
    fx = x - x0,
    fy = y - y0
  const x1 = Math.min(width - 1, x0 + 1),
    y1 = Math.min(height - 1, y0 + 1)
  const a = texelAt(page, x0, y0),
    b = texelAt(page, x1, y0),
    c = texelAt(page, x0, y1),
    d = texelAt(page, x1, y1)
  for (let n = 0; n < 3; n++) {
    const top = toLinear[data[a + n]] * (1 - fx) + toLinear[data[b + n]] * fx
    const bottom = toLinear[data[c + n]] * (1 - fx) + toLinear[data[d + n]] * fx
    out[n] = top * (1 - fy) + bottom * fy
  }
}

/**
 * The ideal rays of rows [y0, y1): `n` × `n` per pixel, (x, y) at z = 1. The same for every
 * photo of a lens.
 */
export function fillRays(lens, n, rays, y0, y1) {
  let at = y0 * lens.width * n * n * 2
  for (let v = y0; v < y1; v++)
    for (let u = 0; u < lens.width; u++)
      for (let j = 0; j < n; j++)
        for (let i = 0; i < n; i++) {
          const [x, y] = idealRay(lens, u + (i + 0.5) / n - 0.5, v + (j + 0.5) / n - 0.5)
          rays[at++] = x
          rays[at++] = y
        }
}

/**
 * Rows [y0, y1) of a photo: linear RGB, and the depth along the optical axis at each pixel
 * centre (`n` is odd, so the middle sample is the centre). Returns how many samples met sky
 * (`missed`) and how many the back of a triangle (`back`).
 */
export function renderBand(scene, caster, { R, C }, lens, n, sky, rays, y0, y1, colour, depth) {
  const [skyR, skyG, skyB] = sky.map((c) => toLinear[c])
  const samples = n * n,
    centre = (samples - 1) / 2
  const hit = [0, 0, 0]
  let missed = 0,
    back = 0
  caster.reset()
  for (let v = y0; v < y1; v++)
    for (let u = 0; u < lens.width; u++) {
      const pixel = v * lens.width + u
      let r = 0,
        g = 0,
        b = 0
      for (let s = 0; s < samples; s++) {
        const x = rays[(pixel * samples + s) * 2],
          y = rays[(pixel * samples + s) * 2 + 1]
        // Camera rows are its axes, so Rᵀ·(x, y, 1) is the ray in ENU and t the depth.
        const i = caster.cast(
          C[0],
          C[1],
          C[2],
          R[0][0] * x + R[1][0] * y + R[2][0],
          R[0][1] * x + R[1][1] * y + R[2][1],
          R[0][2] * x + R[1][2] * y + R[2][2],
        )
        if (s === centre) depth[pixel] = i < 0 ? NODATA : caster.t
        if (i < 0) {
          missed++
          r += skyR
          g += skyG
          b += skyB
          continue
        }
        if (caster.back) back++
        sample(scene, i, caster.u, caster.v, hit)
        r += hit[0]
        g += hit[1]
        b += hit[2]
      }
      colour[pixel * 3] = r / samples
      colour[pixel * 3 + 1] = g / samples
      colour[pixel * 3 + 2] = b / samples
    }
  return { missed, back }
}

/**
 * Rows [row0, row1) of the surface and orthophoto: one vertical ray at each cell centre,
 * which is a place of the UTM grid, first hit from above. `raster` = {e0, n1, cell, width,
 * top}: the outer west and north edges, and a height above the whole surface. Returns how
 * many cells hold the back of a triangle.
 */
export function rasterBand(scene, caster, frame, raster, row0, row1, heights, rgb) {
  const { e0, n1, cell, width, top } = raster
  const hit = [0, 0, 0]
  let back = 0
  caster.reset()
  for (let row = row0; row < row1; row++)
    for (let col = 0; col < width; col++) {
      const [lat, lon] = frame.toGeodetic(e0 + (col + 0.5) * cell, n1 - (row + 0.5) * cell)
      // The vertical of a place is a straight line, one metre of height a metre long.
      const from = frame.geodeticToEnu(lat, lon, top),
        below = frame.geodeticToEnu(lat, lon, top - 1)
      const i = caster.cast(...from, below[0] - from[0], below[1] - from[1], below[2] - from[2])
      const at = row * width + col
      if (i < 0) {
        heights[at] = NODATA
        continue
      }
      if (caster.back) back++
      heights[at] = top - caster.t
      sample(scene, i, caster.u, caster.v, hit)
      for (let n = 0; n < 3; n++) rgb[at * 3 + n] = toSrgb8(hit[n])
    }
  return back
}
