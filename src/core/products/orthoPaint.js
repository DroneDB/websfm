// Painting a mosaic's block windows from their maps, as the colour passes of
// core/products/ortho.js call it. A painter has, for a window `a` of the pass state
// ({ b, win, n, st }) and a visit `e` ({ m, photo }) of map `mi`:
//   open(a)                        the window's buffers, once its labels are settled
//   colour(a, e, mi, hasOwn, box)  pass 2: the map's cells of the box
//   effective(a)                   → a.eff, per cell the map that coloured it
//   begin(a)                       the multiband blend's pyramids
//   add(a, e, mi, box)             pass 3: the map's correction over its box
//   finish(a)                      → win.rgba and win.labels
// This is the painter on the CPU; workers/gpu/orthoBlendGpu.js is the multiband one on the
// GPU. Pure.

import { AT_STEP, NO_LABEL, forTilesReaching, winCellToSfm } from './orthoWindow.js'
import { blendFromMap, chamferTo, mapSight, sampleColour } from './orthoMosaic.js'
import { multibandBegin, multibandAdd, multibandFinish } from './multiband.js'
import { encodeLinear, srgbToLinear } from './colourGains.js'
import { levelWindow } from './exposureLevel.js'
import { createStepPainter, forSteps } from './orthoSteps.js'

/** A painter other than the CPU one could not paint a group; the CPU one paints it. */
export class PaintFailed extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'PaintFailed'
  }
}

/** The map's colour gains, R, G, B. */
export const gainsOf = (gains, mi) => (gains ? [gains[mi * 3], gains[mi * 3 + 1], gains[mi * 3 + 2]] : [1, 1, 1])

// `kernel` (orthoKernel.js, or null): does the per-cell work where it can, with the same bits.
export function createCpuPainter({
  surface,
  geom,
  gp,
  toSfm,
  opts,
  gains,
  top,
  level,
  seam3,
  ring3,
  depthTolRel,
  maxCost,
  clock,
  kernel,
}) {
  const chamfer = (labels, w, x0, y0, x1, y1, mi, dist) => {
    if (!kernel?.chamfer(labels, w, x0, y0, x1, y1, mi, dist)) chamferTo(labels, w, x0, y0, x1, y1, mi, dist)
  }
  // A feathered mosaic sums several photos in the cells of its seam bands: all of it keeps one
  // sample a cell.
  const paintSteps = seam3 ? null : createStepPainter({ surface, geom, gp, toSfm, depthTolRel, maxCost })
  return {
    open(a) {
      const { win, n, st } = a,
        mbs = st.mb
      Object.assign(win, {
        sums: null,
        msums: mbs.sums.subarray(0, n * 4).fill(0),
        fallback: mbs.fallback.subarray(0, n * 3),
        flags: mbs.flags.subarray(0, n).fill(0),
        dist: mbs.dist.subarray(0, n),
      })
      a.step = { P: [0, 0, 0], g: {}, px: new Float32Array(4) }
      a.viewWin = { ...win, sums: win.msums }
      if (paintSteps) forSteps(win, geom.gsd, (i) => (win.flags[i] = AT_STEP))
    },
    colour(a, e, mi, hasOwn, box) {
      const { win } = a,
        ew = a.b.ew
      const [x0, y0, x1, y1] = box
      if (seam3 && hasOwn) chamfer(win.label, ew, x0, y0, x1, y1, mi, win.dist)
      else if (seam3) for (let r = y0; r < y1; r++) win.dist.fill(0xffff, r * ew + x0, r * ew + x1)
      const painted = kernel?.colour(a.viewWin, geom, gp, e.m, e.photo, mi, depthTolRel, box, seam3, gainsOf(gains, mi))
      if (!painted) blendFromMap(a.viewWin, geom, e.m, e.photo, mi, gp, toSfm, opts, a.step, box, seam3, gains)
      paintSteps?.(a.viewWin, e.m, e.photo, mi, box, gainsOf(gains, mi))
    },
    // The effective label and its colour: the label where it saw the cell, else the
    // pass-1 fallback (as finishMosaicWindow), in linear light, gains applied.
    effective(a) {
      const { win, n, st } = a
      const { mask, label, raw, msums, fallback, flags } = win
      const eff = st.mb.tmp.subarray(0, n)
      for (let i = 0; i < n; i++) {
        const f = flags[i],
          o = 4 * i
        eff[i] = NO_LABEL
        if (!mask[i]) continue
        if (f & 1) eff[i] = label[i]
        else if (f & 2) {
          eff[i] = raw[i]
          msums[o] = fallback[3 * i]
          msums[o + 1] = fallback[3 * i + 1]
          msums[o + 2] = fallback[3 * i + 2]
        }
      }
      a.eff = eff
    },
    begin(a) {
      const t = performance.now()
      const { pyr } = a.st.mb
      if (!kernel?.blendBegin(pyr, a.eff, a.b.ew, a.b.eh)) multibandBegin(pyr, a.b.ew, a.b.eh, a.eff, NO_LABEL)
      clock('pyramid', t)
    },
    // The photo's colour difference to the base over the ring around its cells, then its
    // bands into the pyramid (multiband.js).
    add(a, e, mi, box) {
      const { win, eff, step } = a,
        ew = a.b.ew,
        m = e.m
      const [x0, y0, x1, y1] = box
      const bw = x1 - x0,
        bh = y1 - y0
      const see = mapSight(m, gp.up, depthTolRel, maxCost),
        [g0, g1, g2] = gainsOf(gains, mi)
      const { P, g, px } = step
      const { msums } = win
      // The ring takes only views that pass the depth test.
      g.loose = false
      let t = performance.now()
      chamfer(eff, ew, x0, y0, x1, y1, mi, win.dist)
      const d = win.fallback // free now: the box's colour differences, 3 per cell
      d.fill(0, 0, 3 * bw * bh)
      const gainsAt = [g0, g1, g2]
      const sampled = kernel?.ring(win, geom, gp, m, e.photo, mi, depthTolRel, box, ring3, gainsAt, eff, d)
      const tileRings = (c0, r0, c1, r1) => {
        for (let wr = r0; wr < r1; wr++)
          for (let wc = c0; wc < c1; wc++) {
            const wi = wr * ew + wc,
              dd = win.dist[wi]
            if (dd === 0 || dd > ring3 || eff[wi] === NO_LABEL) continue
            winCellToSfm(win, geom, gp, toSfm, wc, wr, win.data[wi], P)
            if (!see(P, g) || !sampleColour(m, e.photo, g, px)) continue
            const q = 3 * ((wr - y0) * bw + wc - x0),
              wo = 4 * wi
            d[q] = g0 * srgbToLinear(px[0]) - msums[wo]
            d[q + 1] = g1 * srgbToLinear(px[1]) - msums[wo + 1]
            d[q + 2] = g2 * srgbToLinear(px[2]) - msums[wo + 2]
          }
      }
      if (!sampled) forTilesReaching(win, geom, m, gp.affine, x0, y0, x1, y1, tileRings)
      clock('ring', t)
      t = performance.now()
      const { pyr } = a.st.mb,
        eh = a.b.eh
      if (!kernel?.blendAdd(pyr, x0, y0, bw, bh, d, eff, ew, eh, mi)) multibandAdd(pyr, x0, y0, bw, bh, d, eff, mi)
      clock('pyramid', t)
    },
    finish(a) {
      const { win, eff, n, st } = a
      const t = performance.now()
      if (!kernel?.blendFinish(st.mb.pyr, win.msums, a.b.ew, a.b.eh)) multibandFinish(st.mb.pyr, win.msums)
      clock('pyramid', t)
      const { rgba, labels, msums } = win
      if (level) levelWindow(msums, level, win.x0, win.y0, a.b.ew, a.b.eh)
      if (kernel?.compose(eff, msums, labels, rgba, top)) return
      for (let i = 0; i < n; i++) {
        const l = eff[i],
          o = 4 * i
        labels[i] = l
        if (l === NO_LABEL) continue
        encodeLinear(rgba, o, msums[o], msums[o + 1], msums[o + 2], top)
        rgba[o + 3] = 255
      }
    },
  }
}
