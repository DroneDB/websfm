// What a mosaic's colour passes read of each photo, and the photo cut down to it. The
// labels of every block come first (core/products/ortho.js), so the pixels a photo gives
// are known before it is decoded: the ones under the cells it owns, the ones it stands in
// for, and the seam band around both. A photo is then decoded once, cut to the tiles that
// hold those pixels, and the passes run on the cut as they would on the whole photo. Pure.

import { CHUNK_BYTES, PHOTO_TILE, TILE_BYTES, winCellToSfm } from './orthoWindow.js'

// ── Labels between the passes ─────────────────────────────────────────────────

// A block window's label plane in runs of equal labels along its rows: per run its label
// (high 16 bits) and its length less one (low 16 bits).
export function encodeRuns(plane) {
  const n = plane.length
  const walk = (put) => {
    let k = 0
    for (let i = 0; i < n;) {
      const l = plane[i]
      let j = i + 1
      while (j < n && plane[j] === l && j - i < 65536) j++
      put?.(k, ((l << 16) | (j - i - 1)) >>> 0)
      k++
      i = j
    }
    return k
  }
  const runs = new Uint32Array(walk())
  walk((k, v) => (runs[k] = v))
  return runs
}
export function decodeRuns(runs, plane) {
  let i = 0
  for (const v of runs) {
    const end = i + (v & 0xffff) + 1
    plane.fill(v >>> 16, i, end)
    i = end
  }
  return plane
}

// ── The pixels each photo gives ───────────────────────────────────────────────

// The side of the tiles in which a depth map's pixels are marked as read. Seams wind, and cells far from a photo's own region take it as a
// stand-in, so what is read of a photo is a scatter of patches rather than one piece.
const MAP_TILE = 8

/**
 * Per map, the tiles of its pixels that the colour passes look at. `metas`: { width,
 * height } per map. Only a union, so neither the order of the blocks nor of the workers
 * changes it.
 * → { tiles(mi) (made on the first call), of(mi) (or null), pack(), merge(packed) }
 */
export function createNeeds(metas) {
  const all = new Map() // mi → Uint8Array, 1 for a tile that is read
  const tiles = (mi) => {
    let t = all.get(mi)
    if (!t) {
      t = new Uint8Array(Math.ceil(metas[mi].width / MAP_TILE) * Math.ceil(metas[mi].height / MAP_TILE))
      all.set(mi, t)
    }
    return t
  }
  return {
    tiles,
    of: (mi) => all.get(mi) ?? null,
    pack: () => [...all].map(([mi, marked]) => ({ mi, marked })),
    merge(packed) {
      for (const { mi, marked } of packed) {
        const t = tiles(mi)
        for (let i = 0; i < t.length; i++) t[i] |= marked[i]
      }
      return this
    },
  }
}

/**
 * Add what one block's colour passes read to `needs`: for each of the block's maps the
 * cells that carry its label, or its label of the first pass, and every cell within
 * `reach` cells of them, projected into the map. `win`: the window with its heights,
 * `raw` and `label`; `maps`: the block's maps; `slot`: map → its place in `maps`, −1 for
 * the others.
 * `kernel` (orthoKernel.js, or null) marks the cells where it can, the same ones.
 * → the maps that colour part of the block, ascending
 */
export function collectNeeds(win, grid, gp, toSfm, metas, { maps, slot, reach }, needs, kernel = null) {
  const { w, h, raw, label } = win
  const k = maps.length
  // Per map and window row, the span of its cells; then the span with the reach around it.
  const lo = new Int32Array(k * h).fill(w),
    hi = new Int32Array(k * h).fill(-1),
    top = new Int32Array(k).fill(h),
    bottom = new Int32Array(k).fill(-1)
  const cell = (l, r, c) => {
    const j = slot[l]
    if (j === undefined || j < 0) return
    const o = j * h + r
    if (c < lo[o]) lo[o] = c
    if (c > hi[o]) hi[o] = c
    if (r < top[j]) top[j] = r
    bottom[j] = r
  }
  for (let r = 0, i = 0; r < h; r++)
    for (let c = 0; c < w; c++, i++) {
      const l = label[i],
        rl = raw[i]
      // (NO_LABEL has no slot)
      cell(l, r, c)
      if (rl !== l) cell(rl, r, c)
    }
  const users = []
  const spans = new Int32Array(3 * h) // a map's rows: row, first cell, last cell
  for (let j = 0; j < k; j++) {
    if (bottom[j] < 0) continue
    const mi = maps[j]
    users.push(mi)
    if (!needs) continue
    const marked = needs.tiles(mi),
      across = Math.ceil(metas[mi].width / MAP_TILE)
    let n = 0
    for (let r = Math.max(0, top[j] - reach), r1 = Math.min(h - 1, bottom[j] + reach); r <= r1; r++) {
      let c0 = w,
        c1 = -1
      for (let q = Math.max(top[j], r - reach), q1 = Math.min(bottom[j], r + reach); q <= q1; q++) {
        if (lo[j * h + q] < c0) c0 = lo[j * h + q]
        if (hi[j * h + q] > c1) c1 = hi[j * h + q]
      }
      if (c1 < 0) continue
      spans[n++] = r
      spans[n++] = Math.max(0, c0 - reach)
      spans[n++] = Math.min(w - 1, c1 + reach)
    }
    if (!kernel?.needs(win, grid, gp, metas[mi], spans, n / 3, marked, across))
      markCells(win, grid, gp, toSfm, metas[mi], spans.subarray(0, n), marked, across)
  }
  return users
}

// The tiles of map `meta` (`across` a row) that the window cells of `spans` fall in.
function markCells(win, grid, gp, toSfm, meta, spans, marked, across) {
  const { w, data, mask } = win
  const P = [0, 0, 0]
  for (let k = 0; k < spans.length; k += 3) {
    const r = spans[k]
    for (let c = spans[k + 1]; c <= spans[k + 2]; c++) {
      const i = r * w + c
      if (!mask[i]) continue
      winCellToSfm(win, grid, gp, toSfm, c, r, data[i], P)
      markPoint(meta, P, marked, across)
    }
  }
}

/** Mark the tile of map `meta` that the point P (SfM) falls in. */
export function markPoint({ R, t, K, width: mw, height: mh }, P, marked, across = Math.ceil(mw / MAP_TILE)) {
  // As mapSight projects it (orthoMosaic.js): only a point on the map can take colour.
  const zc = R[2][0] * P[0] + R[2][1] * P[1] + R[2][2] * P[2] + t[2]
  if (!(zc > 1e-9)) return
  const ui = Math.round(K.fx * ((R[0][0] * P[0] + R[0][1] * P[1] + R[0][2] * P[2] + t[0]) / zc) + K.cx)
  const vi = Math.round(K.fy * ((R[1][0] * P[0] + R[1][1] * P[1] + R[1][2] * P[2] + t[1]) / zc) + K.cy)
  if (ui < 0 || vi < 0 || ui >= mw || vi >= mh) return
  marked[Math.floor(vi / MAP_TILE) * across + Math.floor(ui / MAP_TILE)] = 1
}

/** What createNeeds holds once every one of these maps is marked. */
export const needsBytes = (metas) =>
  metas.reduce((n, m) => n + Math.ceil(m.width / MAP_TILE) * Math.ceil(m.height / MAP_TILE), 0)

/** The chunks that hold a cut of `bytes`. */
export const chunksFor = (bytes) => Math.ceil(bytes / CHUNK_BYTES)
const inChunks = (bytes) => chunksFor(bytes) * CHUNK_BYTES
/** The most a photo of `width` × `height` pixels takes: all of its tiles, in whole chunks. */
export const wholeCutBytes = (width, height) =>
  inChunks(TILE_BYTES * Math.ceil(width / PHOTO_TILE) * Math.ceil(height / PHOTO_TILE))
/** One array that holds a cut (`bytes` of it), as its chunks: views, not copies. */
export const chunkViews = (data) =>
  Array.from({ length: chunksFor(data.byteLength) }, (_, k) => data.subarray(k * CHUNK_BYTES, (k + 1) * CHUNK_BYTES))

// Photo pixels added around where the edge of a marked tile lands.
const EDGE_PAD = 2

// The tiles of a decoded photo that hold what is read of it (`marked`, of a map with
// `mapWidth` × `mapHeight` pixels), with the neighbours a bilinear sample takes: each
// marked tile's outline goes through the lens, and the box around it is taken. → 1 per tile
function photoTiles(marked, mapWidth, mapHeight, { width: w, height: h, map }) {
  const nx = Math.ceil(w / PHOTO_TILE),
    ny = Math.ceil(h / PHOTO_TILE)
  const out = new Uint8Array(nx * ny)
  if (!marked) return out.fill(1)
  const at = map ?? ((x, y) => ({ x, y }))
  const tile = (v, n) => Math.floor(Math.max(0, Math.min(n - 1, v)) / PHOTO_TILE)
  const across = Math.ceil(mapWidth / MAP_TILE)
  for (let t = 0; t < marked.length; t++) {
    if (!marked[t]) continue
    const u0 = (t % across) * MAP_TILE,
      v0 = Math.floor(t / across) * MAP_TILE
    const u1 = Math.min(mapWidth, u0 + MAP_TILE),
      v1 = Math.min(mapHeight, v0 + MAP_TILE)
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity
    // The outline, its corners and the middles of its sides (pixel centres are integers).
    for (let k = 0; k < 9; k++) {
      if (k === 4) continue
      const q = at(u0 - 0.5 + ((k % 3) * (u1 - u0)) / 2, v0 - 0.5 + (Math.floor(k / 3) * (v1 - v0)) / 2)
      if (!Number.isFinite(q.x + q.y)) return out.fill(1)
      x0 = Math.min(x0, q.x)
      x1 = Math.max(x1, q.x)
      y0 = Math.min(y0, q.y)
      y1 = Math.max(y1, q.y)
    }
    const c1 = tile(x1 + 1 + EDGE_PAD, w),
      r1 = tile(y1 + 1 + EDGE_PAD, h)
    for (let r = tile(y0 - EDGE_PAD, h); r <= r1; r++)
      for (let c = tile(x0 - EDGE_PAD, w); c <= c1; c++) out[r * nx + c] = 1
  }
  return out
}

/**
 * What is kept of a decoded photo: `marked`, its depth map's tiles that are read
 * (createNeeds; null: all of the photo), and `m` that map.
 * → { tiles, bytes }: tile t of the photo (PHOTO_TILE a side, row by row, whole also at the
 *   edges) is tile tiles[t] of the cut, or not in it (−1)
 */
export function cutLayout(photo, marked, m) {
  const keep = photoTiles(marked, m?.width, m?.height, photo)
  const tiles = new Int32Array(keep.length)
  let kept = 0
  for (let t = 0; t < keep.length; t++) tiles[t] = keep[t] ? kept++ : -1
  return { tiles, bytes: kept * TILE_BYTES }
}

/**
 * A decoded photo (RGBA, or packed RGB) cut to `layout` (cutLayout), as packed RGB in
 * `chunks` (chunksFor(bytes) of them).
 * → { chunks, channels: 3, width, height (the whole photo's), tiles }
 */
export function cutPhoto(photo, { tiles }, chunks) {
  const { data, width, height } = photo,
    ch = photo.channels ?? 4
  const nx = Math.ceil(width / PHOTO_TILE)
  const perChunk = CHUNK_BYTES / TILE_BYTES
  for (let t = 0; t < tiles.length; t++) {
    if (tiles[t] < 0) continue
    const c0 = (t % nx) * PHOTO_TILE,
      r0 = Math.floor(t / nx) * PHOTO_TILE
    const w = Math.min(PHOTO_TILE, width - c0),
      h = Math.min(PHOTO_TILE, height - r0)
    const out = chunks[Math.floor(tiles[t] / perChunk)],
      start = (tiles[t] % perChunk) * TILE_BYTES
    for (let r = 0; r < h; r++) {
      const from = ((r0 + r) * width + c0) * ch,
        to = start + 3 * r * PHOTO_TILE
      if (ch === 3) out.set(data.subarray(from, from + 3 * w), to)
      else
        for (let c = 0, i = from, j = to; c < w; c++, i += 4, j += 3) {
          out[j] = data[i]
          out[j + 1] = data[i + 1]
          out[j + 2] = data[i + 2]
        }
    }
  }
  return { chunks, channels: 3, width, height, tiles }
}

// What the tiles of a cut hold beside the pixels that are read, along the edges of a patch.
const EDGE_SHARE = 1.4

/** The bytes a photo's cut takes, about, in whole chunks: from what is read of its depth map (`marked`,
 *  null: all) and the decoded photo's pixels per depth-map pixel along a side. */
export function cutBytesExpected(marked, { width, height }, pxPerMapPx) {
  let px = 0
  if (!marked) px = width * height
  else for (const t of marked) px += t * MAP_TILE * MAP_TILE * EDGE_SHARE
  return inChunks(3 * px * pxPerMapPx * pxPerMapPx)
}
