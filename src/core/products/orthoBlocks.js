// The block size and the memory a tiled orthophoto needs (core/products/ortho.js
// orthorectifyTiled walks the grid in these blocks). Pure.

import { seamGrid, SEAM_CANDIDATES } from './seamCut.js'
import { MULTIBAND_LEVELS, MULTIBAND_BYTES_PER_CELL } from './multiband.js'
import { mosaicMode, orthoHalo } from './orthoMosaic.js'
import { RUN_DEFAULTS } from './orthoColour.js'
import { sampleSurfaceWindow } from './surface.js'
import { boxReachesMap, newLabels } from './orthoWindow.js'
import { createMultiband } from './multiband.js'
import { fillArray } from '../bigArray.js'
import { ORTHO_TILE } from './rasterSize.js'

export const ORTHO_BLOCK = 2048
// A split ortho's block side (workers/ops/ortho.js orthoPlan): ORTHO_BLOCK, halved
// while the grid has fewer blocks than workers that could take them, down to
// ORTHO_BLOCK_MIN. The workers share out blocks, so a small ortho in one 2,048² block ran
// on one of them. Every block computes the cells it would in a larger one (its halo
// holds what its seams and fills read), so the ortho is the same bits at any block size
// (orthoMosaic.test.js); a smaller block costs more halo and more map visits. That holds as
// it is in a frame with an exact affine. In a projected CRS the cells take the affine of
// their tile of the window, so a run in smaller blocks than its normal ones keeps the tiles
// of those (`opts.normalBlock`, orthoWindow.js winTiles). For the same reason the normal block
// side is that of the largest pool (NORMAL_SHARES), whatever the workers of this computer:
// else the same ortho would differ from one computer to another.
export const ORTHO_BLOCK_MIN = 1024
const NORMAL_SHARES = 7 // workers/computeClient.js MAX_POOL_SIZE, less the one that writes
export function orthoBlockSize(width, height, shares = NORMAL_SHARES) {
  let b = ORTHO_BLOCK
  while (b > ORTHO_BLOCK_MIN && Math.ceil(width / b) * Math.ceil(height / b) < shares) b /= 2
  return b
}

// The largest block window: core + halo on both sides, plus up to align − 1 cells per
// side where a multiband window rounds out to its pyramid lattice.
export function maxWindow(W, H, B, halo, align) {
  const ext = B + 2 * halo + 2 * (align - 1)
  return { ew: Math.min(W, ext), eh: Math.min(H, ext) }
}

// The part of a side of `size` cells that the window of the block at `at` spans: its core
// and the halo, clipped to the grid and rounded out to the pyramid lattice.
const windowSpan = (at, size, { B, halo, align }) => [
  Math.max(0, Math.floor((at - halo) / align) * align),
  Math.min(size, Math.ceil((Math.min(size, at + B) + halo) / align) * align),
]

/** The cells of all the block windows together: the halos overlap. */
export function orthoWindowCells({ width, height, blockSize = ORTHO_BLOCK, halo, align }) {
  const along = (size) => {
    let cells = 0
    for (let at = 0; at < size; at += blockSize) {
      const [from, to] = windowSpan(at, size, { B: blockSize, halo, align })
      cells += to - from
    }
    return cells
  }
  return along(width) * along(height)
}

// The block layout and per-cell working bytes of a tiled run, for the caller's preflight.
// Per extended-window cell: height 4 + mask 1 + rgba 4 + label 2 + the gap fill's sample
// flags 1 + the stats' luma 4, plus the blend's state: 8 'best' / 33 'average' / for
// 'mosaic' raw, final + smoothing labels 6, score 8, sums 16, fallback 12, flags 1, distance 2,
// and for multiband its pyramids (multiband.js). Per core cell the handed-out copies,
// rgba 4 + label 2. `stage`: of a mosaic split over workers, 'labels' is the label pass
// alone (no colour, pyramids or core copies) and 'colour' the passes after it (no score).
// A graph-cut mosaic holds its coarse labels (2 B per coarse cell) throughout, and before
// the blocks its survey of the candidates (orthoSeamSurveyBytes): orthoTiledWorkingBytes is
// whichever is larger, orthoBlockBytes one block alone.
export function orthoTiledWorkingBytes(options) {
  const block = orthoBlockBytes(options)
  const { width, height, blend = RUN_DEFAULTS.blend, seamline = 'nadir' } = options
  if (!mosaicMode({ blend, seamline }).graphcut) return block
  return Math.max(block + orthoCutBytes(width, height), orthoSeamSurveyBytes(width, height))
}

/** The graph cut's coarse labels. */
export const orthoCutBytes = (width, height) => {
  const { cw, ch } = seamGrid(width, height)
  return 2 * cw * ch
}

export function orthoBlockBytes({
  width,
  height,
  blend = RUN_DEFAULTS.blend,
  fillRadius = RUN_DEFAULTS.fillRadius,
  seamWidth = 0,
  seamline = 'nadir',
  seamBlend = 'feather',
  blendLevels = MULTIBAND_LEVELS,
  blockSize = ORTHO_BLOCK,
  stage = null,
  maxCost = RUN_DEFAULTS.maxCost,
}) {
  const mode = mosaicMode({ blend, seamline, seamBlend, blendLevels })
  const halo = orthoHalo({ width, height, blend, fillRadius, seamWidth, seamline, seamBlend, blendLevels })
  const { ew, eh } = maxWindow(width, height, blockSize, halo, mode.align)
  // A cost limit keeps a byte of marks a cell (orthoWindow.js).
  const marks = maxCost < Infinity ? 1 : 0
  // height 4 + mask 1 + raw, label and smoothing labels 6 + score 8
  if (stage === 'labels') return ew * eh * (19 + marks)
  const state = marks + (blend === 'average' ? 33 : blend === 'mosaic' ? 6 + (stage ? 0 : 8) + 16 + 12 + 1 + 2 : 8)
  const pyramids = mode.multiband ? MULTIBAND_BYTES_PER_CELL : 0
  return ew * eh * (4 + 1 + 4 + state + pyramids + 2 + 1 + 4) + orthoCoreBytes({ width, height, blockSize })
}

/** A finished block as it is handed out: rgba 4 + label 2 per core cell. */
export const orthoCoreBytes = ({ width, height, blockSize = ORTHO_BLOCK }) =>
  6 * Math.min(width, blockSize) * Math.min(height, blockSize)

/** What the writer makes of a finished block before its tiles are compressed: the tiles of
 *  the levels cut from it and the block halved for each (geotiff.js createCogBuilder). */
export function orthoWriterBytes({ width, height, blockSize = ORTHO_BLOCK }) {
  const side = (v) => Math.ceil(Math.min(v, blockSize) / ORTHO_TILE) * ORTHO_TILE
  return Math.ceil((4 * side(width) * side(height) * 5) / 3)
}

/** The first level of the GeoTIFF whose tiles span several blocks: the writer keeps it whole. */
export function orthoOverviewBytes({ width, height, blockSize = ORTHO_BLOCK }) {
  let f = 1
  while ((blockSize / f) % ORTHO_TILE === 0) f *= 2
  return 4 * Math.ceil(width / f) * Math.ceil(height / f)
}

// The graph-cut survey before the blocks: per coarse cell its height + mask, the
// candidates (their count 1; image 2, footprint 4, colour 3, data cost 4 each) and the
// solver's labels, slots, edges and flags (35), plus a min-cut graph over at most the whole
// coarse grid (58 B/node).
export function orthoSeamSurveyBytes(width, height) {
  const { cw, ch } = seamGrid(width, height)
  return cw * ch * (5 + 1 + SEAM_CANDIDATES * 13 + 35) + (cw + 2) * (ch + 2) * 58
}

// A tiled run's pre-pass (orthorectifyTiled): the grid's height range and mean (row-major,
// as the single pass reads them), the surface cell count, and each block core's height
// range for the cull. B: the block side; nbx × nby blocks.
export function surveyHeights(surface, geom, B, nbx, nby) {
  const { width: W, height: H } = geom
  const nBlocks = nbx * nby
  const blockLo = fillArray(new Float64Array(nBlocks), Infinity),
    blockHi = fillArray(new Float64Array(nBlocks), -Infinity)
  const rowData = new Float32Array(W),
    rowMask = new Uint8Array(W)
  let zLo = Infinity,
    zHi = -Infinity,
    zMid = 0,
    surfaceCells = 0
  for (let row = 0; row < H; row++) {
    sampleSurfaceWindow(surface, geom, 0, row, W, 1, rowData, rowMask)
    const base = Math.floor(row / B) * nbx
    for (let col = 0; col < W; col++) {
      if (!rowMask[col]) continue
      const z = rowData[col]
      if (z < zLo) zLo = z
      if (z > zHi) zHi = z
      zMid += (z - zMid) / ++surfaceCells
      const bi = base + Math.floor(col / B)
      if (z < blockLo[bi]) blockLo[bi] = z
      if (z > blockHi[bi]) blockHi[bi] = z
    }
  }
  return { blockLo, blockHi, zLo, zHi, zMid, surfaceCells }
}

// The block windows of a tiled run (core + halo, clipped to the grid; a multiband window
// rounded out to its pyramid lattice) and the maps that can see each. The window reaches
// at most `reach` blocks over, so those blocks' core ranges bound every height in it.
export function blockWindows({ geom, B, nbx, nby, halo, align, blockLo, blockHi, gp, metas }) {
  const { width: W, height: H } = geom
  const reach = Math.ceil((halo + align - 1) / B)
  const blocks = []
  for (let by = 0; by < nby; by++)
    for (let bx = 0; bx < nbx; bx++) {
      const col0 = bx * B,
        row0 = by * B,
        bw = Math.min(B, W - col0),
        bh = Math.min(B, H - row0)
      const [ex0, ex1] = windowSpan(col0, W, { B, halo, align }),
        [ey0, ey1] = windowSpan(row0, H, { B, halo, align })
      let lo = Infinity,
        hi = -Infinity
      for (let ny = Math.max(0, by - reach); ny <= Math.min(nby - 1, by + reach); ny++) {
        for (let nx = Math.max(0, bx - reach); nx <= Math.min(nbx - 1, bx + reach); nx++) {
          lo = Math.min(lo, blockLo[ny * nbx + nx])
          hi = Math.max(hi, blockHi[ny * nbx + nx])
        }
      }
      const maps = []
      if (lo <= hi) {
        // The cull with the block's own affine (and its grown box) when the frame has none.
        const near = gp.local([
          geom.originX + (ex0 + 0.5) * geom.gsd,
          geom.originX + (ex1 - 0.5) * geom.gsd,
          geom.originY - (ey1 - 0.5) * geom.gsd,
          geom.originY - (ey0 + 0.5) * geom.gsd,
          lo,
          hi,
        ])
        for (let mi = 0; mi < metas.length; mi++) if (boxReachesMap(metas[mi], near, near.box)) maps.push(mi)
      }
      blocks.push({ col0, row0, bw, bh, ex0, ey0, ew: ex1 - ex0, eh: ey1 - ey0, maps, empty: !(lo <= hi) })
    }
  return blocks
}

// The blocks of `blockWindows` as parts of the run's normal blocks, of `normal` cells a side
// (a multiple of B): each gets `of`, the normal block that holds it, with that one's window
// and maps. A normal block's heights range over its parts'.
export function partsOfNormal(blocks, { normal, B, nbx, nby, blockLo, blockHi, ...rest }) {
  const f = normal / B
  if (!Number.isInteger(f)) throw new Error(`orthorectifyTiled: blocks of ${B} are no part of blocks of ${normal}`)
  const nx = Math.ceil(nbx / f),
    ny = Math.ceil(nby / f)
  const lo = fillArray(new Float64Array(nx * ny), Infinity),
    hi = fillArray(new Float64Array(nx * ny), -Infinity)
  const at = (bi) => Math.floor(Math.floor(bi / nbx) / f) * nx + Math.floor((bi % nbx) / f)
  for (let bi = 0; bi < blocks.length; bi++) {
    lo[at(bi)] = Math.min(lo[at(bi)], blockLo[bi])
    hi[at(bi)] = Math.max(hi[at(bi)], blockHi[bi])
  }
  const whole = blockWindows({ ...rest, B: normal, nbx: nx, nby: ny, blockLo: lo, blockHi: hi })
  blocks.forEach((b, bi) => (b.of = whole[at(bi)]))
}

// A tiled run's window buffers, sized once for the largest window: one set per block of
// a group (`groups`, lists of block indices). `stage` 'labels': what the label pass uses.
export function windowStates({ W, H, B, halo, align, groups, opts, metas, mosaic, multiband, mode, stage, take }) {
  take ??= (Type, n) => new Type(n)
  const win0 = maxWindow(W, H, B, halo, align),
    maxCells = win0.ew * win0.eh
  const average = opts.blend === 'average',
    colour = stage !== 'labels'
  const groupSize = groups.reduce((n, g) => Math.max(n, g.length), 0)
  return Array.from({ length: groupSize }, () => ({
    buf: {
      data: take(Float32Array, maxCells),
      mask: take(Uint8Array, maxCells),
      rgba: colour ? take(Uint8ClampedArray, maxCells * 4) : null,
      scores: average || mosaic ? null : take(Float64Array, maxCells),
      sums: average ? take(Float64Array, maxCells * 4) : null,
      tiers: average ? take(Uint8Array, maxCells) : null,
      marks: opts.maxCost < Infinity ? take(Uint8Array, maxCells) : null,
      labels: colour ? newLabels(maxCells, opts, metas.length, take) : null,
    },
    mb: mosaic
      ? {
          raw: take(Uint16Array, maxCells),
          label: take(Uint16Array, maxCells),
          tmp: take(Uint16Array, maxCells),
          score: stage === 'colour' ? null : take(Float64Array, maxCells),
          ...(colour && {
            sums: take(Float32Array, maxCells * 4),
            fallback: take(Float32Array, maxCells * 3),
            flags: take(Uint8Array, maxCells),
            dist: take(Uint16Array, maxCells),
            pyr: multiband ? createMultiband(win0.ew, win0.eh, mode.levels, take) : null,
          }),
        }
      : null,
    // map index → its position in the block's map list, -1 for a map the block does not see
    slot: new Int32Array(metas.length).fill(-1),
  }))
}
