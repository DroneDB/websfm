// The compute workers' pixel decoder (compute.worker.js, and the depth run's helpers,
// depthHelper.worker.js). Worker-only: OffscreenCanvas and createImageBitmap.

import { resizeScale } from '../core/sfm/geometry.js'
import { isPyramid, openPyramid, rasterizePyramid } from './rasterSource.js'

// Decode an image URL (blob: URLs work in a worker) and draw it into an
// OffscreenCanvas, downscaled so the longest side is ≤ maxDim. Returns RGBA
// pixels, the working dimensions, the nominal scale, the per-axis factors the
// rounded size actually applied (`scaleXY`, for K and sample maps — they differ
// from `scale` by up to ½ px over the image), and the original (natural) dimensions.
// A bare "Failed to fetch" names neither the URL nor the stage it died in, and
// the three plausible causes — a revoked/foreign blob: URL, a blocked request,
// an undecodable payload — are indistinguishable in that message. Keep the URL
// (blob:/http: are short; a data: URL is truncated) attached to every failure.
function describeUrl(url) {
  if (typeof url !== 'string') return String(url)
  return url.length > 120 ? `${url.slice(0, 120)}… (${url.length} chars)` : url
}

export async function rasterize(url, maxDim, { channel = false } = {}) {
  // An image past the canvas limit is a tiled pyramid (rasterSource.js), read at the
  // level the request needs; same result shape. `channel`: a grey pyramid comes back as
  // its one channel (`channel`, no `data`); a decoded file is always RGBA.
  if (isPyramid(url)) return rasterizePyramid(await openPyramid(url), maxDim, { channel })
  let resp
  try {
    resp = await fetch(url)
  } catch (err) {
    throw new Error(`rasterize: fetch failed for ${describeUrl(url)} — ${err?.message ?? err}`, { cause: err })
  }
  if (!resp.ok) throw new Error(`rasterize: HTTP ${resp.status} for ${describeUrl(url)}`)
  const blob = await resp.blob()
  let bmp
  try {
    bmp = await createImageBitmap(blob)
  } catch (err) {
    throw new Error(
      `rasterize: decode failed for ${describeUrl(url)} ` +
        `(${blob.type || 'no content-type'}, ${blob.size} B) — ${err?.message ?? err}`,
      { cause: err },
    )
  }
  const natW = bmp.width,
    natH = bmp.height
  const scale = Math.min(1, maxDim / Math.max(natW, natH))
  const width = Math.round(natW * scale)
  const height = Math.round(natH * scale)
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(bmp, 0, 0, width, height)
  const { data } = ctx.getImageData(0, 0, width, height)
  bmp.close()
  return { data, width, height, scale, scaleXY: resizeScale(width, height, natW, natH), natW, natH }
}
