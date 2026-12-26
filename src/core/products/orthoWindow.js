// The orthophoto's low-level geometry, shared by every pass (ortho.js) and the mosaic
// (orthoMosaic.js): projecting into a map, sampling a photo, a ground cell's 3D point,
// the window's tiles of linearised cells, and the conservative map/box cull.
// Pure: no Vue/Pinia/OPFS/DOM.
import { sampleRgbaBilinear, sampleRgbBilinear } from './undistort.js'
import { fillArray } from '../bigArray.js'

// Project a world point into a map, requiring it in front of the camera.
// Returns { u, v, depth } (u,v continuous px) or null.
export function projectInto(m, P) {
  const { R, t, K } = m
  const zc = R[2][0] * P[0] + R[2][1] * P[1] + R[2][2] * P[2] + t[2]
  if (!(zc > 1e-9)) return null
  const xc = R[0][0] * P[0] + R[0][1] * P[1] + R[0][2] * P[2] + t[0]
  const yc = R[1][0] * P[0] + R[1][1] * P[1] + R[1][2] * P[2] + t[1]
  return { u: K.fx * (xc / zc) + K.cx, v: K.fy * (yc / zc) + K.cy, depth: zc }
}

// The per-cell source label (Uint16Array): which map coloured the cell, NO_LABEL where
// none did. Only 'best' has one ('average' mixes every visible view), and only below
// 65,535 maps — otherwise null.
export const NO_LABEL = 0xffff

export const newLabels = (n, opts, nMaps) =>
  opts.blend !== 'average' && nMaps < NO_LABEL ? new Uint16Array(n).fill(NO_LABEL) : null

// A decoded photo: RGBA, or packed RGB with `channels: 3` (the products worker's loader),
// whole or cut to some of its tiles (orthoCrops.js).
export const samplePhoto = (photo, x, y, px) =>
  photo.tiles
    ? sampleCut(photo, x, y, px)
    : (photo.channels === 3 ? sampleRgbBilinear : sampleRgbaBilinear)(
        photo.data,
        photo.width,
        photo.height,
        x,
        y,
        px,
        0,
      )

/** The side of the tiles a photo's cut is kept in (orthoCrops.js cutPhoto). */
export const PHOTO_TILE = 32
const TILE_SHIFT = 5, // PHOTO_TILE as a shift
  TILE_MASK = PHOTO_TILE - 1
/** A tile in packed RGB. */
export const TILE_BYTES = 3 * PHOTO_TILE * PHOTO_TILE
const CHUNK_SHIFT = 7,
  CHUNK_MASK = (1 << CHUNK_SHIFT) - 1
/** The pieces of memory a cut lies in, each of so many tiles: all of one size, so that one a
 *  photo gives back serves any other (orthoPhotos.js createPhotoBroker). */
export const CHUNK_BYTES = TILE_BYTES << CHUNK_SHIFT

/** A sample outside the part of photo `mi` that was kept: the caller reads it whole. */
export class CutMiss extends Error {
  constructor(mi) {
    super(`photo ${mi}: a sample outside its cut`)
    this.mi = mi
  }
}

// undistort.js sampleRgbBilinear on a photo's cut: the same pixels, clamped to the edges
// of the whole photo, and the same arithmetic. Only the place of a pixel differs: tile n of
// the cut is in chunk n >> CHUNK_SHIFT.
function sampleCut(photo, x, y, out) {
  const { chunks, width: w, height: h, tiles } = photo
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(x)))
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(y)))
  const x1 = Math.min(w - 1, x0 + 1),
    y1 = Math.min(h - 1, y0 + 1)
  const fx = x - x0,
    fy = y - y0
  const nx = Math.ceil(w / PHOTO_TILE)
  const tx0 = x0 >> TILE_SHIFT,
    tx1 = x1 >> TILE_SHIFT,
    row0 = (y0 >> TILE_SHIFT) * nx,
    row1 = (y1 >> TILE_SHIFT) * nx
  const t00 = tiles[row0 + tx0],
    t10 = tiles[row0 + tx1],
    t01 = tiles[row1 + tx0],
    t11 = tiles[row1 + tx1]
  if (t00 < 0 || t10 < 0 || t01 < 0 || t11 < 0) throw new CutMiss(photo.mi)
  const in0 = (y0 & TILE_MASK) << TILE_SHIFT,
    in1 = (y1 & TILE_MASK) << TILE_SHIFT
  const d00 = chunks[t00 >> CHUNK_SHIFT],
    one = t00 === t11 // (most samples lie in one tile)
  const d10 = one ? d00 : chunks[t10 >> CHUNK_SHIFT],
    d01 = one ? d00 : chunks[t01 >> CHUNK_SHIFT],
    d11 = one ? d00 : chunks[t11 >> CHUNK_SHIFT]
  const i00 = (t00 & CHUNK_MASK) * TILE_BYTES + 3 * (in0 + (x0 & TILE_MASK)),
    i10 = (t10 & CHUNK_MASK) * TILE_BYTES + 3 * (in0 + (x1 & TILE_MASK)),
    i01 = (t01 & CHUNK_MASK) * TILE_BYTES + 3 * (in1 + (x0 & TILE_MASK)),
    i11 = (t11 & CHUNK_MASK) * TILE_BYTES + 3 * (in1 + (x1 & TILE_MASK))
  for (let c = 0; c < 3; c++) {
    const top = d00[i00 + c] * (1 - fx) + d10[i10 + c] * fx
    const bot = d01[i01 + c] * (1 - fx) + d11[i11 + c] * fx
    out[c] = top * (1 - fy) + bot * fy
  }
}

export const cameraCentre = ({ R, t }) => [
  -(R[0][0] * t[0] + R[1][0] * t[1] + R[2][0] * t[2]),
  -(R[0][1] * t[0] + R[1][1] * t[1] + R[2][1] * t[2]),
  -(R[0][2] * t[0] + R[1][2] * t[1] + R[2][2] * t[2]),
]

// A cell centre of the grid in SfM coordinates, into P.
export function cellToSfm(grid, affine, toSfm, col, row, z, P) {
  const x = grid.originX + (col + 0.5) * grid.gsd,
    y = grid.originY - (row + 0.5) * grid.gsd
  if (affine) {
    const { c0, P0, A } = affine,
      dx = x - c0[0],
      dy = y - c0[1],
      dz = z - c0[2]
    P[0] = P0[0] + A[0] * dx + A[1] * dy + A[2] * dz
    P[1] = P0[1] + A[3] * dx + A[4] * dy + A[5] * dz
    P[2] = P0[2] + A[6] * dx + A[7] * dy + A[8] * dz
  } else {
    const q = toSfm([x, y, z])
    P[0] = q[0]
    P[1] = q[1]
    P[2] = q[2]
  }
}

// Within a block window, a map usually sees a part only: the window is split into
// WIN_TILE² tiles and a pass visits only the tiles the map can see (the block cull's
// exact box test, per tile with its own height range), so it computes exactly what a
// loop over every cell would. `winTiles` sets the ranges up once per window.
export const WIN_TILE = 64

// Per tile, the frame without an exact affine (gp.local): the affine for its culls, and
// for its cells when it misses by under CELL_AFFINE_TOL of a cell (else the cells take
// the exact frame). The transform does not depend on the map, so a window's tiles are
// fitted once for all the maps that visit it.
//
// An affine depends on the tile it is fitted to, so the tiles must not depend on how the
// grid is cut into blocks. `lattice` (a run in smaller blocks than its normal ones):
// { x0, y0, w, h, heights(x0, y0, w, h, data, mask) }, the window of the normal block
// this one is part of and the surface's heights. The tiles are then that window's, whole,
// so a cell gets the affine, and the bits, it has in the normal block.
// `win.tiles`: nx × ny tiles, the first starting `sx`, `sy` cells before the window.
const CELL_AFFINE_TOL = 1e-3

export function winTiles(win, grid = null, gp = null, lattice = null) {
  if (lattice && gp && !gp.affine && gp.local) return latticeTiles(win, grid, gp, lattice)
  const { w, h, data, mask } = win,
    nx = Math.ceil(w / WIN_TILE),
    ny = Math.ceil(h / WIN_TILE)
  const lo = fillArray(new Float64Array(nx * ny), Infinity),
    hi = fillArray(new Float64Array(nx * ny), -Infinity)
  for (let r = 0; r < h; r++) {
    const tr = Math.floor(r / WIN_TILE) * nx
    for (let c = 0; c < w; c++) {
      const i = r * w + c
      if (!mask[i]) continue
      const t = tr + Math.floor(c / WIN_TILE),
        z = data[i]
      if (z < lo[t]) lo[t] = z
      if (z > hi[t]) hi[t] = z
    }
  }
  let near = null,
    cellAff = null
  if (gp && !gp.affine && gp.local) {
    near = new Array(nx * ny).fill(null)
    cellAff = new Array(nx * ny).fill(null)
    for (let t = 0; t < nx * ny; t++) {
      if (!(lo[t] <= hi[t])) continue
      const c0 = (t % nx) * WIN_TILE,
        r0 = Math.floor(t / nx) * WIN_TILE
      const box = [win.x0 + c0, win.y0 + r0, win.x0 + Math.min(w, c0 + WIN_TILE), win.y0 + Math.min(h, r0 + WIN_TILE)]
      fitTile(t, box, lo[t], hi[t], grid, gp, near, cellAff)
    }
  }
  win.tiles = { nx, ny, sx: 0, sy: 0, lo, hi, near, cellAff }
}

// The affine of tile `t`, over grid cells [x0, x1) × [y0, y1) with heights lo to hi.
function fitTile(t, [x0, y0, x1, y1], lo, hi, { gsd, originX, originY }, gp, near, cellAff) {
  const fit = gp.local([
    originX + (x0 + 0.5) * gsd,
    originX + (x1 - 0.5) * gsd,
    originY - (y1 - 0.5) * gsd,
    originY - (y0 + 0.5) * gsd,
    lo,
    hi,
  ])
  near[t] = fit
  if (fit.err <= CELL_AFFINE_TOL * gsd * fit.stretch) cellAff[t] = fit
}

// winTiles on the tiles of another window that holds this one.
function latticeTiles(win, grid, gp, { x0: lx, y0: ly, w: lw, h: lh, heights }) {
  const tx0 = Math.floor((win.x0 - lx) / WIN_TILE),
    ty0 = Math.floor((win.y0 - ly) / WIN_TILE)
  const nx = Math.ceil((win.x0 + win.w - lx) / WIN_TILE) - tx0,
    ny = Math.ceil((win.y0 + win.h - ly) / WIN_TILE) - ty0
  const lo = fillArray(new Float64Array(nx * ny), Infinity),
    hi = fillArray(new Float64Array(nx * ny), -Infinity)
  const near = new Array(nx * ny).fill(null),
    cellAff = new Array(nx * ny).fill(null)
  const data = new Float32Array(WIN_TILE * WIN_TILE),
    mask = new Uint8Array(WIN_TILE * WIN_TILE)
  for (let t = 0; t < nx * ny; t++) {
    const x0 = lx + (tx0 + (t % nx)) * WIN_TILE,
      y0 = ly + (ty0 + Math.floor(t / nx)) * WIN_TILE
    const x1 = Math.min(lx + lw, x0 + WIN_TILE),
      y1 = Math.min(ly + lh, y0 + WIN_TILE)
    const n = (x1 - x0) * (y1 - y0)
    heights(x0, y0, x1 - x0, y1 - y0, data, mask)
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue
      if (data[i] < lo[t]) lo[t] = data[i]
      if (data[i] > hi[t]) hi[t] = data[i]
    }
    if (lo[t] <= hi[t]) fitTile(t, [x0, y0, x1, y1], lo[t], hi[t], grid, gp, near, cellAff)
  }
  win.tiles = { nx, ny, sx: win.x0 - lx - tx0 * WIN_TILE, sy: win.y0 - ly - ty0 * WIN_TILE, lo, hi, near, cellAff }
}

/** The affine of the tile that window cell (c, r) is in, or null (the exact frame). */
export function tileAffine(tiles, c, r) {
  if (!tiles?.cellAff) return null
  return tiles.cellAff[Math.floor((r + tiles.sy) / WIN_TILE) * tiles.nx + Math.floor((c + tiles.sx) / WIN_TILE)] ?? null
}

// A window cell (c, r) into SfM: the frame's exact affine, else its tile's (winTiles),
// else the exact frame.
export function winCellToSfm(win, grid, gp, toSfm, c, r, z, P) {
  const aff = gp.affine ?? tileAffine(win.tiles, c, r)
  cellToSfm(grid, aff, toSfm, win.x0 + c, win.y0 + r, z, P)
}

// Call fn(c0, r0, c1, r1) for the part of window box [bx0, bx1) × [by0, by1) in each tile
// that map m can see (every tile when the frame is not affine).
export function forTilesReaching(win, grid, m, affine, bx0, by0, bx1, by1, fn) {
  const { nx, sx, sy, lo, hi } = win.tiles,
    { gsd, originX, originY } = grid
  for (let ty = Math.floor((by0 + sy) / WIN_TILE); ty * WIN_TILE - sy < by1; ty++)
    for (let tx = Math.floor((bx0 + sx) / WIN_TILE); tx * WIN_TILE - sx < bx1; tx++) {
      const t = ty * nx + tx
      if (!(lo[t] <= hi[t])) continue
      const c0 = Math.max(bx0, tx * WIN_TILE - sx),
        r0 = Math.max(by0, ty * WIN_TILE - sy)
      const c1 = Math.min(bx1, (tx + 1) * WIN_TILE - sx, win.w),
        r1 = Math.min(by1, (ty + 1) * WIN_TILE - sy, win.h)
      if (affine) {
        const box = [
          originX + (win.x0 + c0 + 0.5) * gsd,
          originX + (win.x0 + c1 - 0.5) * gsd,
          originY - (win.y0 + r1 - 0.5) * gsd,
          originY - (win.y0 + r0 + 0.5) * gsd,
          lo[t],
          hi[t],
        ]
        if (!boxReachesMap(m, affine, box)) continue
      } else if (win.tiles.near?.[t]) {
        // The tile's own affine, its whole (grown) box: never culls what the frame sees.
        const near = win.tiles.near[t]
        if (!boxReachesMap(m, near, near.box)) continue
      }
      fn(c0, r0, c1, r1)
    }
}

// Can any cell of the frame-coordinate box [x0,x1]×[y0,y1]×[z0,z1] land on map m?
// Projected through the grid's affine toSfm, the box is a parallelepiped; u and v are
// linear-fractional in the point, so where the box lies wholly in front of the camera
// their extremes are at its corners. A box straddling the camera plane is kept; one
// wholly behind it is not (depth is affine too).
export function boxReachesMap(m, affine, [x0, x1, y0, y1, z0, z1]) {
  const { c0, P0, A } = affine,
    { R, t, K } = m
  let behind = 0,
    straddle = false
  let uMin = Infinity,
    uMax = -Infinity,
    vMin = Infinity,
    vMax = -Infinity
  for (let k = 0; k < 8; k++) {
    const dx = (k & 1 ? x1 : x0) - c0[0],
      dy = (k & 2 ? y1 : y0) - c0[1],
      dz = (k & 4 ? z1 : z0) - c0[2]
    const X = P0[0] + A[0] * dx + A[1] * dy + A[2] * dz
    const Y = P0[1] + A[3] * dx + A[4] * dy + A[5] * dz
    const Z = P0[2] + A[6] * dx + A[7] * dy + A[8] * dz
    const zc = R[2][0] * X + R[2][1] * Y + R[2][2] * Z + t[2]
    if (!(zc > 1e-9)) {
      behind++
      straddle = true
      continue
    }
    const xc = R[0][0] * X + R[0][1] * Y + R[0][2] * Z + t[0]
    const yc = R[1][0] * X + R[1][1] * Y + R[1][2] * Z + t[1]
    const u = K.fx * (xc / zc) + K.cx,
      v = K.fy * (yc / zc) + K.cy
    if (u < uMin) uMin = u
    if (u > uMax) uMax = u
    if (v < vMin) vMin = v
    if (v > vMax) vMax = v
  }
  if (behind === 8) return false
  if (straddle) return true
  // The kernel accepts round(u) ∈ [0, width − 1], i.e. u ∈ [−½, width − ½).
  return uMax >= -1.5 && uMin <= m.width + 0.5 && vMax >= -1.5 && vMin <= m.height + 0.5
}
