// Dense Stage A's rasters: each photo decoded at the working size and moved into the
// pinhole frame the sparse cameras use (distortion folded out, a film scan warped to its
// canonical frame, a fisheye onto a wider canvas), its mask moved the same way, and the
// cache that keeps each raster, its mask and its grey plane while a later map needs it.
// The depth preview PNG is here too. Moved from workers/ops/dense.js (R2).

import { buildMaskLookup } from '../../utils/maskCanvas.js'
import { hasDistortion } from '../../core/sfm/distortion.js'
import { hasRefraction } from '../../core/sfm/refraction.js'
import { makeSampleMap } from '../../core/sfm/displayFrame.js'
import {
  resampleRgba,
  resampleMaskLut,
  pinholeFrameSize,
  fisheyeCanvas,
  resampleRgbaMarked,
  resampleGrey,
  resampleGreyMarked,
} from '../../core/products/undistort.js'
import { rgbaToGray, scaleK } from '../../core/dense/mvs.js'
import { scaleAxes } from '../../core/sfm/geometry.js'
import { depthColor } from '../../core/products/colormap.js'
import { percentileRange } from '../../core/io/rasterStyle.js'
import { clamp } from '../../core/stats.js'
import { createMemLedger, keptPhotoBytes } from '../../core/dense/memBudget.js'
import { createPlaneRoom } from '../../core/dense/keptPlanes.js'
import { DENSE_TUNING } from '../../core/tuning.js'

// ── Raster → pinhole frame ──────────────────────────────────────────────────
// Every raster dense reads must live in the same pinhole frame as the sparse
// cloud: distortion folded out, and for a film scan the scan→canonical affine
// applied too. The *map* comes from core/sfm/displayFrame.js `makeSampleMap`
// (one composition, shared with the image view's residual overlay and the
// undistorted-image export) and the *resampling* from core/products/undistort.js.
// Dense supplies the two scale factors because it works at reduced resolution.

// A working raster's per-axis scale: what the rounded resize applied (rasterize's
// scaleXY), never the nominal `scale` alone — see geometry.js scaleK.
export const gridScale = (r) => r.scaleXY ?? r.scale

// Any distortion to remove (calibrated OR self-calibrated), a rolling-shutter
// photo to move onto its principal row's pose (`rs`, RSH-4), or atmospheric refraction
// (refraction.js)?
export function hasAnyDistortion(dist, selfCal, rs = null, refraction = null) {
  return hasDistortion(dist) || hasDistortion(selfCal) || !!rs || hasRefraction(refraction)
}

// Remove lens distortion from a working-resolution raster. Kfull is the
// native-resolution K; output and source share the working grid, so both scales
// are its per-axis factors (`r.scaleXY`). A no-op when both bags are empty — that early return is what
// keeps the common EXIF-only case free (a pure scale change is still a real map).
//
// A fisheye goes onto a wider canvas (undistort.js fisheyeCanvas): the raster then
// carries `pad` (the principal-point shift, full-res px — use paddedK), `outside`
// (0/1 LUT of canvas pixels off the photo) and, like every undistorted raster,
// `undist` = { map, sw, sh } to move a photo-space mask the same way (undistortedMask).
// `photo` = { width, height } of the full-resolution photo.
// A raster held as RGBA (`data`) or as its grey plane (`channel`, a greyscale photo),
// resampled through `map` with the samples off the photo marked; → { data: the raster's
// own field, outside }.
function resampleMarked(r, map, ow, oh) {
  if (r.channel) {
    const g = resampleGreyMarked(r.channel, r.width, r.height, map, ow, oh)
    return { data: { data: null, channel: g.data }, outside: g.outside }
  }
  const c = resampleRgbaMarked(r, map, ow, oh)
  return { data: { data: c.data }, outside: c.outside }
}

export function undistortRaster(r, Kfull, dist, selfCal, photo = null, rs = null, refraction = null) {
  if (!hasAnyDistortion(dist, selfCal, rs, refraction)) return r
  const base = makeSampleMap({
    K: Kfull,
    dist,
    selfCal,
    rs,
    refraction,
    outScale: gridScale(r),
    srcScale: gridScale(r),
  })
  const canvas = !hasDistortion(selfCal) && photo ? fisheyeCanvas(Kfull, dist, photo.width, photo.height) : null
  if (!canvas) {
    // An ordinary lens on its own grid: a barrel-distorted photo's undistorted corners
    // (and a rolling-shutter shift's edge) sample off the photo. Mark them `outside`, as
    // the fisheye canvas does, so matching and fusion skip them instead of reading the
    // resampler's edge fill as texture.
    const { data, outside } = resampleMarked(r, base, r.width, r.height)
    return { ...r, ...data, ...(outside ? { outside } : {}), undist: { map: base, sw: r.width, sh: r.height } }
  }
  const [sx, sy] = scaleAxes(gridScale(r))
  const ox = canvas.dx * sx,
    oy = canvas.dy * sy
  const map = (u, v) => base(u - ox, v - oy)
  const ow = Math.round(canvas.width * sx),
    oh = Math.round(canvas.height * sy)
  const { data, outside } = resampleMarked(r, map, ow, oh)
  return {
    ...r,
    ...data,
    width: ow,
    height: oh,
    pad: { dx: canvas.dx, dy: canvas.dy },
    outside,
    undist: { map, sw: r.width, sh: r.height },
  }
}

// The camera's K for an undistorted raster's grid (before scaling to it): a widened
// fisheye canvas shifts the principal point by its pad; the focal is unchanged.
export const paddedK = (K, r) => (r.pad ? { ...K, cx: K.cx + r.pad.dx, cy: K.cy + r.pad.dy } : K)

// A photo-space mask (1 = excluded) on an undistorted raster's grid, nearest sample,
// OR the canvas pixels off the photo. Null when there is nothing to exclude.
export async function undistortedMask(mask, r) {
  let lut = null
  if (mask) {
    lut = await buildMaskLookup(mask, r.undist ? r.undist.sw : r.width, r.undist ? r.undist.sh : r.height)
    if (r.undist) lut = resampleMaskLut(lut, r.undist.sw, r.undist.sh, r.undist.map, r.width, r.height)
  }
  if (!r.outside) return lut
  if (!lut) return r.outside
  const out = new Uint8Array(lut.length)
  for (let k = 0; k < lut.length; k++) out[k] = lut[k] || r.outside[k] ? 1 : 0
  return out
}

// ── Film scan → canonical warp (F4) ─────────────────────────────────────────
// A film image's sparse cameras use the canonical K, so its dense reference
// raster must live in the canonical pixel frame too. We warp the scan raster
// into that frame with the SAME transform chain the sparse ingest applied, only
// inverted (output canonical px → sample the scan). The canonical working grid
// is sized so its long side ≈ maxDim (matching non-film rasters). Returns a
// raster carrying what the mask warp needs (scanDims, fid, canonK, dist).
export function filmSampleMap(canonK, dist, fid, cScale, scanScale, selfCal, refraction = null) {
  return makeSampleMap({
    K: canonK,
    dist,
    selfCal,
    refraction,
    fiducial: fid,
    outScale: cScale,
    srcScale: scanScale,
  })
}

export function warpFilmRaster(r, canonK, dist, fid, maxDim, selfCal, refraction = null) {
  const { width: sw, height: sh } = r
  const scanScale = gridScale(r)
  const { frame } = fid
  const cScale = maxDim / Math.max(frame.width, frame.height)
  const { width: ow, height: oh } = pinholeFrameSize({ fiducial: fid, scale: cScale })
  const useDist = hasDistortion(dist) ? dist : null
  const useSelf = hasDistortion(selfCal) ? selfCal : null
  const useRefraction = hasRefraction(refraction) ? refraction : null
  const map = filmSampleMap(canonK, useDist, fid, cScale, scanScale, useSelf, useRefraction)
  return {
    // The canonical grid is defined by cScale on both axes (the map above), so K
    // scales uniformly; only the scan it samples has rounded per-axis factors.
    ...(r.channel
      ? { data: null, channel: resampleGrey(r.channel, sw, sh, map, ow, oh) }
      : { data: resampleRgba(r, map, ow, oh) }),
    width: ow,
    height: oh,
    scale: cScale,
    scaleXY: [cScale, cScale],
    fid,
    canonK,
    dist: useDist,
    selfCal: useSelf,
    refraction: useRefraction,
    scanDims: { w: sw, h: sh, scale: scanScale },
  }
}

// Warp a scan-space mask LUT (built at scan working size) into the canonical
// working grid of raster `r` (a warpFilmRaster output). Nearest sample.
export async function filmMaskLut(mask, r) {
  const sd = r.scanDims
  const scanLut = await buildMaskLookup(mask, sd.w, sd.h)
  const map = filmSampleMap(r.canonK, r.dist, r.fid, r.scale, sd.scale, r.selfCal, r.refraction)
  return resampleMaskLut(scanLut, sd.w, sd.h, map, r.width, r.height)
}

// Greyscale rasters (R = G = B everywhere) kept as one channel, which is also their grey
// plane: v itself. (rgbaToGray's weighted sum of (v, v, v) truncates to v − 1 for about a
// quarter of the values, a rounding error of the float sum, not a grey.)
export function isGreyRgba(data) {
  for (let o = 0; o < data.length; o += 4) if (data[o] !== data[o + 1] || data[o] !== data[o + 2]) return false
  return true
}
export function firstChannel(data) {
  const v = new Uint8Array(data.length >> 2)
  for (let i = 0; i < v.length; i++) v[i] = data[i * 4]
  return v
}
export function rgbFromChannel(v, rgb = new Uint8Array(v.length * 3)) {
  for (let i = 0; i < v.length; i++) rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = v[i]
  return rgb
}

// Extract a tightly-packed RGB buffer (drop alpha) from RGBA pixels.
export function rgbFromRgba(data, w, h, rgb = new Uint8Array(w * h * 3)) {
  for (let i = 0; i < w * h; i++) {
    rgb[i * 3] = data[i * 4]
    rgb[i * 3 + 1] = data[i * 4 + 1]
    rgb[i * 3 + 2] = data[i * 4 + 2]
  }
  return rgb
}

// The preview's colour range is read from about this many of a map's pixels.
const PREVIEW_RANGE_SAMPLES = 2 ** 15

// Render a depth plane to a colourized PNG Blob for the image viewer's depth
// overlay (a Blob, not a data URL: it crosses to the page by reference and stays
// off both V8 heaps). Valid depths are normalised to a blue→red ramp (near = red) between
// their 2nd and 98th percentile, so that a few far off, which the cross-view filter has not
// seen yet, do not leave the rest one colour; holes are transparent so the underlying image
// shows through.
// At most DENSE_TUNING.depthPreviewMaxDim on its long side, nearest sample.
export async function depthToPng(depth, w, h) {
  const step = Math.max(1, Math.floor(depth.length / PREVIEW_RANGE_SAMPLES))
  const sample = []
  for (let i = 0; i < depth.length; i += step) if (depth[i] > 0) sample.push(depth[i])
  const [lo, hi] = percentileRange(sample) ?? [0, 1]
  const f = Math.min(1, DENSE_TUNING.depthPreviewMaxDim / Math.max(w, h))
  const pw = Math.max(1, Math.round(w * f)),
    ph = Math.max(1, Math.round(h * f))
  const img = new ImageData(pw, ph)
  for (let i = 0; i < pw * ph; i++) {
    const sx = Math.min(w - 1, Math.floor(((i % pw) + 0.5) / f)),
      sy = Math.min(h - 1, Math.floor((Math.floor(i / pw) + 0.5) / f))
    const d = depth[sy * w + sx]
    const o = i * 4
    if (d > 0) {
      // Near = warm (t→1), far = cool (t→0).
      const t = clamp(1 - (d - lo) / (hi - lo), 0, 1)
      const [r, g, b] = depthColor(t)
      img.data[o] = r
      img.data[o + 1] = g
      img.data[o + 2] = b
      img.data[o + 3] = 255
    } else {
      img.data[o] = 0
      img.data[o + 1] = 0
      img.data[o + 2] = 0
      img.data[o + 3] = 0
    }
  }
  const canvas = new OffscreenCanvas(pw, ph)
  canvas.getContext('2d', { willReadFrequently: true }).putImageData(img, 0, 0)
  return canvas.convertToBlob({ type: 'image/png' })
}

// One photo's raster as the run holds it, from the file: decoded at the working size,
// moved into the pinhole frame the sparse cameras use, with its mask on that grid and its
// grey plane. `meta`: its camera ({ K, dist, selfCal, fid, rs, refraction, photo }),
// `mask`: its mask file. Runs in the depth worker or in one of its helpers
// (depthHelpers.js). → { r, mask, gray, ms: { raster, mask, gray } }, `r` with only what
// the run reads of it, so that it crosses from a helper.
export async function prepareRaster(rasterize, { url, maxDim, meta, mask }) {
  const tR = performance.now()
  // A grey pyramid (a large film scan) is read as its one channel, never as RGBA.
  let r = await rasterize(url, maxDim, { channel: true })
  // A greyscale raster (a film scan) is held as its one channel: four bytes a
  // pixel for every raster still needed filled the tab's buffer pool on a film
  // block at High (7.5 GB). Decided before the warp, which then moves one channel
  // instead of four; the colours come out bit for bit the same.
  if (r.data && isGreyRgba(r.data)) r = { ...r, data: null, channel: firstChannel(r.data) }
  // Undistort at ingest so every dense consumer stays pinhole (mirrors sparse).
  if (meta?.fid) {
    // Film scan: warp into the canonical frame (composes calibrated + self-cal).
    r = warpFilmRaster(r, meta.K, meta.dist, meta.fid, maxDim, meta.selfCal, meta.refraction)
  } else if (meta?.dist || meta?.selfCal || meta?.rs || meta?.refraction) {
    r = undistortRaster(r, meta.K, meta.dist, meta.selfCal, meta.photo, meta.rs, meta.refraction)
  }
  // A colour photo whose warp left only grey (its colour all off the frame).
  if (r.data && isGreyRgba(r.data)) r = { ...r, data: null, channel: firstChannel(r.data) }
  const tM = performance.now()
  const lut = r.fid ? (mask ? await filmMaskLut(mask, r) : null) : await undistortedMask(mask, r)
  const tG = performance.now()
  // A grey raster's channel is its grey plane, the same array: nothing writes into
  // either, and a film scan holds one byte a pixel for both (and its mask).
  const gray = r.channel ?? rgbaToGray(r.data, r.width, r.height)
  const ms = { raster: tM - tR, mask: tG - tM, gray: performance.now() - tG }
  const { data = null, channel, width, height, scale, scaleXY, pad, fid } = r
  const held = { data, width, height, scale, scaleXY }
  if (channel) held.channel = channel
  if (pad) held.pad = pad
  if (fid) held.fid = fid
  return { r: held, mask: lut, gray, ms }
}

// The reference of one depth map as PatchMatch reads it, from its camera (`im`) and its
// prepared raster (prepareRaster).
export const referenceView = (im, { r, gray }) => ({
  gray,
  width: r.width,
  height: r.height,
  K: scaleK(paddedK(im.K, r), gridScale(r)),
  cam: { R: im.R, t: im.t },
})

// A source of it. Source masks (film frame / fiducials) must be excluded from the ZNCC
// match, not just from the reference's own depth: otherwise a reference pixel finds a
// spurious low-cost match against a neighbour's high-contrast border, leaking those edges
// into the depth map. The mask is on the raster's grid (moved as the raster was: the film
// scan→canonical warp, or the plain distortion map; a widened fisheye canvas also excludes
// its pixels off the photo).
export const sourceView = (im, { r, gray, mask }) => ({
  gray,
  w: r.width,
  h: r.height,
  K: scaleK(paddedK(im.K, r), gridScale(r)),
  cam: { R: im.R, t: im.t },
  mask,
})

// What a first pass keeps of its prepared photos for the geometric pass over the same
// photos, so that it decodes none of them again: the grey plane and the mask (the
// reference's colours are in its first-pass map), up to `limit` bytes, the photos that no
// longer fit left to be decoded again. They are moved into memory of their own
// (core/dense/keptPlanes.js), with room for what the maps derive from them.
export function createKeptRasters() {
  // Photos are known by their uuid: a source may be any object (a File, a pyramid), and a
  // copy of it in each call.
  const held = new Map() // uuid → { signature, prepared }
  let bytes = 0,
    limit = 0,
    room = null,
    refused = null
  // What the preparation depends on: a photo is taken back only as it would be made.
  const signature = ({ maxDim, meta, mask }) => JSON.stringify([maxDim, meta, mask?.size ?? null])
  const clear = () => {
    held.clear()
    bytes = 0
    room = null
  }
  return {
    // Empty the store and keep up to `max` bytes from here on. `onRefused()` is told when
    // the browser gives less: no further photo is kept.
    start(max, onRefused = null) {
      clear()
      limit = max
      room = createPlaneRoom(max)
      refused = onRefused
    },
    clear,
    // What the kept photos take.
    get bytes() {
      return bytes
    },
    // → the photo as the pass reads it: what is kept of it in its new place, or as it came.
    keep(job, made) {
      const size = keptPhotoBytes(made.gray.length, !!made.mask)
      if (held.has(job.uuid) || bytes + size > limit) return made
      const planes = room.keep([made.gray, made.mask], size)
      if (!planes) {
        limit = bytes
        refused?.()
        return made
      }
      bytes += size
      const [gray, mask] = planes
      // A grey photo's channel is its grey plane.
      const r = made.r.channel ? { ...made.r, channel: gray } : made.r
      held.set(job.uuid, { signature: signature(job), prepared: { r: { ...r, data: null }, mask, gray, ms: null } })
      return { ...made, r, mask, gray }
    },
    // → prepareRaster's result without colours and with `ms` null, or null.
    get(job) {
      const entry = held.get(job.uuid)
      return entry?.signature === signature(job) ? entry.prepared : null
    },
  }
}

// The rasters one run of depth maps reads: `images` (every image of the run), `order`
// (the indices this call computes), `srcUuidsByImg` (each one's source views) and
// `maxDim` (the working size). `load` prepares one (prepareRaster). → { prepare, ready,
// prefetch, releaseAfter, imageByUuid, ledger, prepMs }: prepMs also collects the loop's
// other timings.
/** A photo's camera as prepareRaster reads it, from its record of a depth run. */
export const rasterMeta = (im) => ({
  K: im.K,
  dist: im.dist || null,
  selfCal: im.selfCal || null,
  fid: im.fid || null,
  rs: im.rs || null,
  refraction: im.refraction || null,
  photo: im.width > 0 && im.height > 0 ? { width: im.width, height: im.height } : null,
})

export function createRasterCache({
  rasterize,
  images,
  order,
  srcUuidsByImg,
  maxDim,
  load = (job) => prepareRaster(rasterize, job),
}) {
  // Each photo's intrinsics and distortion, so that it is undistorted once (which does not
  // depend on whether it is the reference or a source).
  const metaByUuid = new Map(images.map((im) => [im.uuid, rasterMeta(im)]))
  const imageByUuid = new Map(images.map((im) => [im.uuid, im]))
  const usedSets = new Map(
    order.map((i) => [i, new Set([images[i].uuid, ...srcUuidsByImg.get(i).filter((u) => imageByUuid.has(u))])]),
  )
  const useCount = new Map()
  for (const set of usedSets.values()) for (const uuid of set) useCount.set(uuid, (useCount.get(uuid) || 0) + 1)

  const ledger = createMemLedger()
  // Where the loop's time goes, beside the matching itself (logged at the end): the
  // decode + warp of each raster, its mask, its grey plane.
  const prepMs = { raster: 0, mask: 0, gray: 0, post: 0, saveWait: 0, waited: 0, decoded: 0 }
  // An image's working raster with its mask on that grid and its grey plane, built
  // once and kept as long as any later map needs it (useCount). Each source used to
  // rebuild mask and grey for every map it served: decoding a full-size scan mask and
  // warping it into the film frame, up to seven times per map, was most of the loop's
  // time on the TMA film blocks. A promise, so the next map's images can be prepared
  // while this map matches.
  const prepared = new Map() // uuid → Promise<{ r, mask, gray }>
  const prepare = (im) => {
    if (!prepared.has(im.uuid)) {
      const job = (async () => {
        const { uuid, url, mask: file } = im
        const { r, mask, gray, ms } = await load({ uuid, url, maxDim, meta: metaByUuid.get(uuid), mask: file })
        // `ms` null: taken back from a first pass (createKeptRasters), nothing decoded.
        if (ms) {
          prepMs.decoded++
          prepMs.raster += ms.raster
          prepMs.mask += ms.mask
          prepMs.gray += ms.gray
        }
        const perPx = r.channel ? 1 : r.data ? 5 : 1
        ledger.track(`raster:${uuid}`, r.width * r.height * perPx + (mask ? mask.length : 0))
        return { r, mask, gray }
      })()
      job.catch(() => {}) // a prefetch nobody awaits yet must not be an unhandled rejection
      prepared.set(im.uuid, job)
    }
    return prepared.get(im.uuid)
  }
  // Waits on a preparation, timing only what the loop could not overlap.
  const ready = async (im) => {
    const t = performance.now()
    const p = await prepare(im)
    prepMs.waited += performance.now() - t
    return p
  }
  // Start preparing map k's reference and sources (not awaited).
  const prefetch = (k) => {
    if (k >= order.length) return
    const i = order[k]
    prepare(images[i])
    for (const u of srcUuidsByImg.get(i)) {
      const s = imageByUuid.get(u)
      if (s) prepare(s)
    }
  }
  // Drop every raster this image was the last consumer of (decrement its remaining
  // uses; delete + untrack at zero). Runs on every path out of the loop body.
  const releaseAfter = (i) => {
    for (const uuid of usedSets.get(i)) {
      const c = (useCount.get(uuid) || 0) - 1
      useCount.set(uuid, c)
      if (c <= 0 && prepared.delete(uuid)) ledger.release(`raster:${uuid}`)
    }
  }
  return { prepare, ready, prefetch, releaseAfter, imageByUuid, ledger, prepMs }
}
