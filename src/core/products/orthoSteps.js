// The cells of a mosaic at a step of its surface: the edge of a roof, a wall, a crown. Such a
// cell holds parts of two surfaces that lie far apart in a photo, and one sample at its centre
// takes either, so an edge comes out as a ragged line of single cells. These cells take the
// mean of SIDE × SIDE samples of their photo, each at the height the surface has there.
// Elsewhere the samples would fall within a pixel or two of each other, and one is enough. Pure.

import { AT_STEP, cellToSfm, tileAffine } from './orthoWindow.js'
import { markPoint } from './orthoCrops.js'
import { mapSight, sampleColour } from './orthoMosaic.js'
import { sampleSurfaceWindow } from './surface.js'
import { srgbToLinear } from './colourGains.js'

const SIDE = 2
// A step: the heights of a cell and its neighbours range over more than this many cells, as they
// do on a slope of 76°. With half as many the edges are no better, and twice the cells pay.
const STEP_CELLS = 8

/** Call fn(index) for every cell at a step of a window of cells `gsd` wide, row by row. */
export function forSteps({ w, h, data, mask }, gsd, fn) {
  const most = STEP_CELLS * gsd
  // The least and the largest height of three columns, each over the rows r − 1 to r + 1.
  const lo = [0, 0, 0],
    hi = [0, 0, 0]
  for (let r = 0; r < h; r++) {
    const r0 = Math.max(0, r - 1),
      r1 = Math.min(h - 1, r + 1)
    const column = (c) => {
      const k = (c + 3) % 3
      lo[k] = Infinity
      hi[k] = -Infinity
      if (c < 0 || c >= w) return
      for (let i = r0 * w + c; i <= r1 * w + c; i += w) {
        if (!mask[i]) continue
        const z = data[i]
        if (z < lo[k]) lo[k] = z
        if (z > hi[k]) hi[k] = z
      }
    }
    column(-1)
    column(0)
    for (let c = 0; c < w; c++) {
      column(c + 1)
      if (mask[r * w + c] && Math.max(hi[0], hi[1], hi[2]) - Math.min(lo[0], lo[1], lo[2]) > most) fn(r * w + c)
    }
  }
}

// → (win, c, r, visit): visit(P) for the samples of window cell (c, r) that have a height,
// P in SfM coordinates.
function createSamples(surface, geom, gp, toSfm) {
  const fine = { ...geom, width: geom.width * SIDE, height: geom.height * SIDE, gsd: geom.gsd / SIDE, identity: false }
  const z = new Float32Array(SIDE * SIDE),
    has = new Uint8Array(SIDE * SIDE),
    P = [0, 0, 0]
  return (win, c, r, visit) => {
    const col = (win.x0 + c) * SIDE,
      row = (win.y0 + r) * SIDE
    sampleSurfaceWindow(surface, fine, col, row, SIDE, SIDE, z, has)
    const aff = gp.affine ?? tileAffine(win.tiles, c, r)
    for (let k = 0; k < z.length; k++) {
      if (!has[k]) continue
      cellToSfm(fine, aff, toSfm, col + (k % SIDE), row + Math.floor(k / SIDE), z[k], P)
      visit(P)
    }
  }
}

/** Add what the samples of a labelled window's steps read to `needs` (orthoCrops.js
 *  collectNeeds, which has their centres). */
export function createStepNeeds(surface, geom, gp, toSfm, metas, needs) {
  const samples = createSamples(surface, geom, gp, toSfm)
  return (win, slot) => {
    const { w, label, raw } = win
    forSteps(win, geom.gsd, (i) => {
      for (const mi of label[i] === raw[i] ? [raw[i]] : [label[i], raw[i]]) {
        if (!(slot[mi] >= 0)) continue
        const marked = needs.tiles(mi)
        samples(win, i % w, Math.floor(i / w), (P) => markPoint(metas[mi], P, marked))
      }
    })
  }
}

/**
 * After map `mi` has coloured its cells of `box` (orthoMosaic.js blendFromMap, with no seam
 * band: one photo a cell), give those marked AT_STEP the mean of their samples.
 */
export function createStepPainter({ surface, geom, gp, toSfm, depthTolRel, maxCost }) {
  const samples = createSamples(surface, geom, gp, toSfm)
  const g = {},
    px = new Float32Array(4),
    mean = [0, 0, 0]
  // Part of the cell may be hidden from a photo that sees its centre, and the depth map is often
  // wrong or empty at an edge: a sample is taken all the same. A limit on the matching cost asks
  // for sure colour: then only those that pass the depth test and the limit.
  g.loose = maxCost === Infinity
  return (win, m, photo, mi, [x0, y0, x1, y1], gains) => {
    const { w, label, raw, sums, fallback, flags } = win
    const see = mapSight(m, gp.up, depthTolRel, maxCost)
    for (let r = y0; r < y1; r++)
      for (let c = x0; c < x1; c++) {
        const i = r * w + c
        if (!(flags[i] & AT_STEP)) continue
        const own = label[i] === mi && flags[i] & 1
        if (!own && !(raw[i] === mi && flags[i] & 2)) continue
        let n = 0
        mean.fill(0)
        samples(win, c, r, (P) => {
          if (!see(P, g) || !sampleColour(m, photo, g, px)) return
          for (let k = 0; k < 3; k++) mean[k] += srgbToLinear(px[k])
          n++
        })
        if (!n) continue
        const out = own ? sums : fallback,
          o = own ? 4 * i : 3 * i
        for (let k = 0; k < 3; k++) out[o + k] = (gains[k] * mean[k]) / n
      }
  }
}
