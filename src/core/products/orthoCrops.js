// What a mosaic's colour passes read of each photo, and the photo cut down to it. The
// labels of every block come first (core/products/ortho.js), so the pixels a photo gives
// are known before it is decoded: the ones under the cells it owns, the ones it stands in
// for, and the seam band around both. A photo is then decoded once, cut to those pixels,
// and the passes run on the cut as they would on the whole photo. Pure.

import { winCellToSfm } from './orthoWindow.js'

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

/**
 * Per map, for each row of the depth map, the span of its pixels that the colour passes
 * look at. `metas`: { width, height } per map. Only a union, so neither the order of the
 * blocks nor of the workers changes it.
 * → { rows(mi) (made on the first call), of(mi) (or null), pack(), merge(packed) }
 */
export function createNeeds(metas) {
  const all = new Map() // mi → { lo, hi } per row, inclusive; lo > hi: nothing
  const rows = (mi) => {
    let r = all.get(mi)
    if (!r) {
      const { width, height } = metas[mi]
      r = { lo: new Int32Array(height).fill(width), hi: new Int32Array(height).fill(-1) }
      all.set(mi, r)
    }
    return r
  }
  return {
    rows,
    of: (mi) => all.get(mi) ?? null,
    pack: () => [...all].map(([mi, { lo, hi }]) => ({ mi, lo, hi })),
    merge(packed) {
      for (const { mi, lo, hi } of packed) {
        const r = rows(mi)
        for (let v = 0; v < lo.length; v++) {
          if (lo[v] < r.lo[v]) r.lo[v] = lo[v]
          if (hi[v] > r.hi[v]) r.hi[v] = hi[v]
        }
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
 * → the maps that colour part of the block, ascending
 */
export function collectNeeds(win, grid, gp, toSfm, metas, { maps, slot, reach }, needs) {
  const { w, h, data, mask, raw, label } = win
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
  const P = [0, 0, 0]
  for (let j = 0; j < k; j++) {
    if (bottom[j] < 0) continue
    const mi = maps[j]
    users.push(mi)
    if (!needs) continue
    const { R, t, K, width: mw, height: mh } = metas[mi]
    const span = needs.rows(mi)
    for (let r = Math.max(0, top[j] - reach), r1 = Math.min(h - 1, bottom[j] + reach); r <= r1; r++) {
      let c0 = w,
        c1 = -1
      for (let q = Math.max(top[j], r - reach), q1 = Math.min(bottom[j], r + reach); q <= q1; q++) {
        if (lo[j * h + q] < c0) c0 = lo[j * h + q]
        if (hi[j * h + q] > c1) c1 = hi[j * h + q]
      }
      if (c1 < 0) continue
      c0 = Math.max(0, c0 - reach)
      c1 = Math.min(w - 1, c1 + reach)
      for (let c = c0; c <= c1; c++) {
        const i = r * w + c
        if (!mask[i]) continue
        winCellToSfm(win, grid, gp, toSfm, c, r, data[i], P)
        // As mapSight projects it (orthoMosaic.js): only a cell on the map can take colour.
        const zc = R[2][0] * P[0] + R[2][1] * P[1] + R[2][2] * P[2] + t[2]
        if (!(zc > 1e-9)) continue
        const ui = Math.round(K.fx * ((R[0][0] * P[0] + R[0][1] * P[1] + R[0][2] * P[2] + t[0]) / zc) + K.cx)
        const vi = Math.round(K.fy * ((R[1][0] * P[0] + R[1][1] * P[1] + R[1][2] * P[2] + t[1]) / zc) + K.cy)
        if (ui < 0 || vi < 0 || ui >= mw || vi >= mh) continue
        if (ui < span.lo[vi]) span.lo[vi] = ui
        if (ui > span.hi[vi]) span.hi[vi] = ui
      }
    }
  }
  return users
}

// Depth-map pixels between the points at which a photo's lens is worked out for its cut,
// and the photo pixels added around what they enclose.
const SPAN_STEP = 8
const SPAN_PAD = 2

/**
 * The rows of a decoded photo that cover what `need` ({ lo, hi } per depth-map row)
 * reads, with the neighbours a bilinear sample takes.
 * → { top, lo, hi } (from photo row `top`, columns [lo, hi)), or null for the whole photo
 */
export function photoRows(need, { width: w, height: h, map }) {
  if (!need) return null
  const lo = new Int32Array(h).fill(w),
    hi = new Int32Array(h).fill(0)
  const at = map ?? ((x, y) => ({ x, y }))
  const clamp = (v, n) => Math.max(0, Math.min(n - 1, v))
  let first = h,
    last = -1
  for (let v = 0; v < need.lo.length; v++) {
    const end = need.hi[v] + 0.5
    if (need.hi[v] < need.lo[v]) continue
    let p = null
    for (let u = need.lo[v] - 0.5; ; u = Math.min(end, u + SPAN_STEP)) {
      const q = [at(u, v - 0.5), at(u, v + 0.5)]
      if (p) {
        const xs = [p[0].x, p[1].x, q[0].x, q[1].x],
          ys = [p[0].y, p[1].y, q[0].y, q[1].y]
        const x0 = Math.min(...xs),
          x1 = Math.max(...xs),
          y0 = Math.min(...ys),
          y1 = Math.max(...ys)
        if (!Number.isFinite(x0 + x1 + y0 + y1)) return null
        const c0 = clamp(Math.floor(x0) - SPAN_PAD, w),
          c1 = clamp(Math.floor(x1) + 1 + SPAN_PAD, w) + 1
        const r0 = clamp(Math.floor(y0) - SPAN_PAD, h),
          r1 = clamp(Math.floor(y1) + 1 + SPAN_PAD, h)
        for (let r = r0; r <= r1; r++) {
          if (c0 < lo[r]) lo[r] = c0
          if (c1 > hi[r]) hi[r] = c1
        }
        if (r0 < first) first = r0
        if (r1 > last) last = r1
      }
      if (u >= end) break
      p = q
    }
  }
  if (last < first) return { top: 0, lo: new Int32Array(0), hi: new Int32Array(0) }
  return { top: first, lo: lo.slice(first, last + 1), hi: hi.slice(first, last + 1) }
}

/**
 * The part of a decoded photo (RGBA, or packed RGB) that `need` reads, as packed RGB
 * (null: all of it). `alloc(bytes)` makes its pixels' array.
 * → { data, channels: 3, width, height (the whole photo's), rows: { top, lo, hi, at } }
 */
export function cutPhoto(photo, need, alloc = (n) => new Uint8Array(n)) {
  const { data, width, height } = photo,
    ch = photo.channels ?? 4
  const rows = photoRows(need, photo) ?? {
    top: 0,
    lo: new Int32Array(height),
    hi: new Int32Array(height).fill(width),
  }
  const n = rows.lo.length
  // Where each row's column 0 would be in the cut.
  const at = new Int32Array(n)
  let bytes = 0
  for (let r = 0; r < n; r++) {
    const len = Math.max(0, rows.hi[r] - rows.lo[r])
    at[r] = bytes - 3 * rows.lo[r]
    bytes += 3 * len
  }
  const out = alloc(bytes)
  for (let r = 0, o = 0; r < n; r++) {
    const a = ((rows.top + r) * width + rows.lo[r]) * ch,
      len = Math.max(0, rows.hi[r] - rows.lo[r])
    if (ch === 3) out.set(data.subarray(a, a + 3 * len), o)
    else
      for (let c = 0, i = a, j = o; c < len; c++, i += 4, j += 3) {
        out[j] = data[i]
        out[j + 1] = data[i + 1]
        out[j + 2] = data[i + 2]
      }
    o += 3 * len
  }
  return { data: out, channels: 3, width, height, rows: { ...rows, at } }
}

/** The bytes a photo's cut takes, from what is read of its depth map (`need`, null: all)
 *  and the decoded photo's pixels per depth-map pixel along a side. */
export function cutBytesExpected(need, { width, height }, pxPerMapPx) {
  let px = 0
  if (!need) px = width * height
  else for (let v = 0; v < need.lo.length; v++) if (need.hi[v] >= need.lo[v]) px += need.hi[v] - need.lo[v] + 1 + 8
  return Math.ceil(3 * px * pxPerMapPx * pxPerMapPx)
}
