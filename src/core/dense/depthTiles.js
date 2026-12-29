// Tiled depth maps: a depth-map level too large for one kernel call (the GPU's texture
// side, the GPU's or WebAssembly's memory) runs as overlapping tiles, each its own small
// reference image. Pure geometry and plane copies; depthMap.js runs the tiles.
//
// A crop of a pinhole image is the same camera with the principal point shifted by the
// crop's origin (pixel centres at integer coordinates, geometry.js toScaledPx), so the
// kernels need no change. A source is cropped to the box its view of the tile's frustum
// projects to: the frustum between the run's depthMin and depthMax is a convex solid with
// eight corners (depth is z), the kernels clamp every hypothesis to that range, and a
// convex solid in front of a camera projects inside the box of its corners' projections.

import { relativePose } from './denseGeometry.js'

// Tiles over a w×h plane: cores that split it evenly, each at most `tilePx` a side, and
// crops that reach `overlap` past the core on every side inside the plane. A tile's
// result is kept on its core only, so the window and the propagation near a crop's edge,
// which see less of the image, never reach the finished map. Returns
// [{ x0, y0, x1, y1, cx0, cy0, cx1, cy1 }] (crop and core, end exclusive), row by row.
export function planDepthTiles(w, h, tilePx, overlap = 0) {
  const nx = Math.max(1, Math.ceil(w / tilePx)),
    ny = Math.max(1, Math.ceil(h / tilePx))
  const ov = Math.max(0, Math.round(overlap))
  const tiles = []
  for (let j = 0; j < ny; j++) {
    const cy0 = Math.round((j * h) / ny),
      cy1 = Math.round(((j + 1) * h) / ny)
    for (let i = 0; i < nx; i++) {
      const cx0 = Math.round((i * w) / nx),
        cx1 = Math.round(((i + 1) * w) / nx)
      tiles.push({
        x0: Math.max(0, cx0 - ov),
        y0: Math.max(0, cy0 - ov),
        x1: Math.min(w, cx1 + ov),
        y1: Math.min(h, cy1 + ov),
        cx0,
        cy0,
        cx1,
        cy1,
      })
    }
  }
  return tiles
}

// Below this side a tile is not made smaller for its sources' layers.
const MIN_LAYER_TILE_PX = 256

// The layers that a kernel call over a tile holds its sources in: one a source that sees the
// tile, all as wide as the widest crop and as high as the highest. → { layerPixels, sources }
export function sourceLayers(rects) {
  const seen = rects.filter(Boolean)
  const w = Math.max(0, ...seen.map((r) => r.x1 - r.x0)),
    h = Math.max(0, ...seen.map((r) => r.y1 - r.y0))
  return { layerPixels: w * h, sources: seen.length }
}

// planDepthTiles, each tile with `rects`, where each source can match it (`rectsOf(tile)`).
// `fits(tile)`: whether what a call over it holds fits the GPU. The side is `tilePx` or,
// where a tile does not fit, a smaller one that does: how far a tile's crops reach depends on
// the poses and the depth range, so only the map's own sources say.
export function planSourceTiles(w, h, tilePx, overlap, rectsOf, fits = null) {
  for (let side = tilePx; ; side = Math.floor((3 * side) / 4)) {
    const tiles = planDepthTiles(w, h, side, overlap).map((T) => ({ ...T, rects: rectsOf(T) }))
    if (!fits || side <= MIN_LAYER_TILE_PX || tiles.every(fits)) return tiles
  }
}

// The K of a crop starting at (x0, y0).
export function cropK(K, x0, y0) {
  return { ...K, cx: K.cx - x0, cy: K.cy - y0 }
}

// The box of a source image that can match the reference pixels of `rect` ({ x0, y0, x1,
// y1 }, end exclusive) at depths in [dMin, dMax]: the eight frustum corners projected with
// the source's K and its pose relative to the reference (R, t: X_src = R·X_ref + t), grown
// by `margin` px and clipped to the image. The whole image when a corner lies at or behind
// the source camera (the projection is not bounded there); null when the box misses the
// image (the source does not see the tile).
export function sourceCropRect({ refK, srcK, R, t, rect, dMin, dMax, srcW, srcH, margin = 0 }) {
  let u0 = Infinity,
    v0 = Infinity,
    u1 = -Infinity,
    v1 = -Infinity
  // Pixel edges of the rect: centres x0 … x1 − 1, so the outer edges at ∓½.
  const us = [rect.x0 - 0.5, rect.x1 - 0.5],
    vs = [rect.y0 - 0.5, rect.y1 - 0.5]
  for (const d of [dMin, dMax])
    for (const u of us)
      for (const v of vs) {
        const x = ((u - refK.cx) / refK.fx) * d,
          y = ((v - refK.cy) / refK.fy) * d,
          z = d
        const sx = R[0][0] * x + R[0][1] * y + R[0][2] * z + t[0]
        const sy = R[1][0] * x + R[1][1] * y + R[1][2] * z + t[1]
        const sz = R[2][0] * x + R[2][1] * y + R[2][2] * z + t[2]
        if (!(sz > 1e-9)) return { x0: 0, y0: 0, x1: srcW, y1: srcH }
        const pu = (srcK.fx * sx) / sz + srcK.cx,
          pv = (srcK.fy * sy) / sz + srcK.cy
        if (pu < u0) u0 = pu
        if (pu > u1) u1 = pu
        if (pv < v0) v0 = pv
        if (pv > v1) v1 = pv
      }
  const x0 = Math.max(0, Math.floor(u0 - margin)),
    y0 = Math.max(0, Math.floor(v0 - margin)),
    x1 = Math.min(srcW, Math.ceil(u1 + margin) + 1),
    y1 = Math.min(srcH, Math.ceil(v1 + margin) + 1)
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null
}

/**
 * How far past a tile the crops of its sources reach in a tiled run, for the memory plan: the
 * most that the match of a pixel moves in a source while its depth goes through the searched
 * range, [across, down] as shares of the source's long side. The wider the search and the longer
 * the baseline, the more a crop holds. `uses`: each map's own image and its sources, as indices
 * into `images` ({ R, t, K, width, height }); `depths(i)`: { depthMin, depthMax } of a map.
 */
export function sourceReach(images, uses, depths) {
  const reach = [0, 0]
  for (const [i, ...sources] of uses) {
    const { depthMin, depthMax } = depths(i)
    if (!(depthMax > depthMin)) continue
    const ref = images[i]
    for (const j of sources) {
      const s = images[j]
      const long = Math.max(s.width, s.height)
      const { R, t } = relativePose(ref, s)
      const crop = { refK: ref.K, srcK: s.K, R, t, srcW: s.width, srcH: s.height }
      for (const u of [0, ref.width >> 1, ref.width - 1])
        for (const v of [0, ref.height >> 1, ref.height - 1]) {
          const rect = { x0: u, y0: v, x1: u + 1, y1: v + 1 }
          const r = sourceCropRect({ ...crop, rect, dMin: depthMin, dMax: depthMax })
          if (!r) continue
          reach[0] = Math.max(reach[0], (r.x1 - r.x0) / long)
          reach[1] = Math.max(reach[1], (r.y1 - r.y0) / long)
        }
    }
  }
  return reach
}

// A crop of a row-major plane of `w` columns and `ch` values a pixel, as a new array of
// the same type.
export function cropPlane(plane, w, rect, ch = 1) {
  const cw = rect.x1 - rect.x0,
    chh = rect.y1 - rect.y0
  const out = new plane.constructor(cw * chh * ch)
  for (let v = 0; v < chh; v++) {
    const from = ((rect.y0 + v) * w + rect.x0) * ch
    out.set(plane.subarray(from, from + cw * ch), v * cw * ch)
  }
  return out
}

// Copy a tile's result (a plane over its crop, `ch` values a pixel) into the full plane
// `dst` (`w` columns) on the tile's core only.
export function pasteCore(dst, w, part, tile, ch = 1) {
  const cw = tile.x1 - tile.x0
  const n = (tile.cx1 - tile.cx0) * ch
  for (let y = tile.cy0; y < tile.cy1; y++) {
    const from = ((y - tile.y0) * cw + (tile.cx0 - tile.x0)) * ch
    dst.set(part.subarray(from, from + n), (y * w + tile.cx0) * ch)
  }
}
