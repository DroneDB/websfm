// The orthophoto mosaic's per-cell work in WebAssembly (crates/ortho): the label pass, what
// is read of each photo, the chamfer distances, the colour and ring samples and the
// multiband pyramids, each with the bits of its JavaScript.
//
// The window's arrays live in the module's memory (`arena`), so nothing of them is copied:
// only a visit's depth map and photo cut are. A case the module does not reproduce (a lens
// with trigonometry, a part of a frame without an affine, a photo read whole) is left to the
// JavaScript, which runs on the same arrays: the method that takes one says false and counts
// why (takeFallbacks).

import * as moduleGlue from '../../wasm/ortho/ortho.js'
import { CHUNK_BYTES, CutMiss, cameraCentre, forTilesReaching, takesLoose } from './orthoWindow.js'
import { HIGHLIGHT_KNEE, highlightWhite, srgbTables } from './colourGains.js'
import { hasDistortion } from '../sfm/distortion.js'
import { hasRefraction } from '../sfm/refraction.js'
import { scaleAxes } from '../sfm/geometry.js'

// Numbers of the blocks the module reads (camera.rs, paint.rs).
const MAP_SLOTS = 27,
  WIN_SLOTS = 13,
  LENS_SLOTS = 56,
  PHOTO_SLOTS = 5,
  AFFINE_SLOTS = 15
// The largest arena the module's 32-bit memory is asked for, and what of it the tables, the
// rectangles and the rounding of a run take at most beside its blocks and its copies.
const ARENA_MOST = 2 ** 31,
  ARENA_SLACK = 64 * 2 ** 20

/** The most blocks of `blockBytes` each that one group may hold in the module's memory,
 *  beside `scratchBytes` of copies. */
export const kernelGroupMost = (blockBytes, scratchBytes = 0) =>
  Math.max(1, Math.floor((ARENA_MOST - ARENA_SLACK - scratchBytes) / blockBytes))

const brown = (bag) => [
  ...['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'p1', 'p2'].map((k) => bag[k] ?? 0),
  bag.b1 || 0,
  bag.b2 || 0,
]

/**
 * The lens of a photo as the module reads it, from what core/sfm/displayFrame.js
 * makeSampleMap takes: the same chain under the same conditions. Null where the chain has
 * a step whose bits an engine may choose (a fisheye lens, atmospheric refraction, a film
 * transform that is not affine).
 */
export function lensBlock({
  K,
  dist = null,
  selfCal = null,
  fiducial = null,
  outScale = 1,
  srcScale = 1,
  rs = null,
  refraction = null,
}) {
  const needsDist = !!K && (hasDistortion(dist) || hasDistortion(selfCal))
  const film = fiducial ? (fiducial.transform ?? fiducial.A) : null
  if (needsDist && (dist?.fisheye || selfCal?.fisheye)) return null
  if ((!!K && hasRefraction(refraction)) || (fiducial && !Array.isArray(film))) return null
  const out = new Float64Array(LENS_SLOTS)
  const [ox, oy] = scaleAxes(outScale),
    [qx, qy] = scaleAxes(srcScale)
  out.set([0, ox, oy, qx, qy])
  if (K) out.set([K.fx, K.fy, K.cx, K.cy], 5)
  if (needsDist && hasDistortion(selfCal)) out.set([1, ...brown(selfCal)], 9)
  if (needsDist && hasDistortion(dist)) out.set([1, ...brown(dist)], 20)
  if (K && rs) {
    out.set([1, ...rs.w, rs.tau, rs.depth], 31)
    if (rs.plane) out.set([1, ...rs.plane.n, rs.plane.d], 37)
    out.set([rs.axis ?? 0, rs.h], 42)
  }
  if (fiducial) {
    const { pitchMm, originX, originY, ySign } = fiducial.frame
    out.set([1, ...film, pitchMm, originX, originY, ySign === -1 ? 1 : 0], 44)
  }
  return out
}

const IDENTITY = Float64Array.of(1)

let loading = null

/**
 * The module, loaded once a worker. → a kernel, or null where it cannot be loaded.
 * `source`: the module's bytes or address, for a host that cannot fetch it beside the code.
 */
export function loadOrthoKernel(source) {
  loading ??= createOrthoKernel(source).catch(() => {
    loading = null
    return null
  })
  return loading
}

/** A kernel over its own instance of the module (`glue`: its bindings, one instance each). */
export async function createOrthoKernel(source, glue = moduleGlue) {
  const { memory } = await glue.default(source ? { module_or_path: source } : undefined)
  return createKernel(glue, memory)
}

// The bytes of an array in the arena, each aligned for the SIMD loads.
const round = (n) => Math.ceil(n / 16) * 16

/**
 * What the arena of a run holds. `build(take)` makes the window buffers; `largest`: { depth
 * (values), photo (bytes of a cut), width, height (of a window, in cells), marks (bytes) };
 * `later`: a build that the same worker is to lay out after this one, and the block is made
 * large enough for it too, as a block given back for a larger one stays in the module's
 * memory. → { bytes, sizes (the copies and tables beside the buffers) }
 */
export function arenaLayout(build, { depth, photo, width, height, marks }, later = null) {
  const tiles = (Math.ceil(width / 64) + 2) * (Math.ceil(height / 64) + 2)
  const sizes = [
    ['params', Float64Array, MAP_SLOTS + WIN_SLOTS + LENS_SLOTS + PHOTO_SLOTS],
    ['pointers', Uint32Array, 9],
    ['affines', Float64Array, tiles * AFFINE_SLOTS],
    ['rects', Int32Array, 4 * tiles],
    ['spans', Int32Array, 3 * height],
    ['linear', Float64Array, srgbTables.linear.length],
    ['encoded', Uint8Array, srgbTables.encoded.length],
    ['depth', Float32Array, depth],
    ['photo', Uint8Array, photo],
    // the tile table: a tile of the cut takes 3 KiB
    ['table', Int32Array, Math.ceil(photo / 3072) * 2 + 1024],
    ['marked', Uint8Array, marks],
  ]
  let bytes = 0
  const measure = (Type, n) => {
    bytes += round(Type.BYTES_PER_ELEMENT * n)
    return new Type(0)
  }
  build(measure)
  const now = bytes
  bytes = 0
  later?.(measure)
  bytes = Math.max(now, bytes)
  for (const [, Type, n] of sizes) measure(Type, n)
  return { bytes, sizes }
}

/** Whether the module's memory is asked for an arena of `bytes`. */
export const arenaFits = (bytes) => bytes + 16 <= ARENA_MOST

function createKernel(glue, memory) {
  const { alloc, release } = glue
  // What the run's passes handed back to the JavaScript, by cause.
  const handedBack = new Map()
  const no = (cause) => {
    handedBack.set(cause, (handedBack.get(cause) ?? 0) + 1)
    return false
  }
  // The one block of the module's memory a worker holds, grown for a larger run.
  let block = null // { at, bytes }
  let scratch = null // the run's: views into the block, and the largest a visit may copy

  /**
   * The arrays of a run. `build(take)` makes the window buffers with `take(Type, n)`; it is
   * called twice, once to measure them. `largest` and `later` as arenaLayout's. → what
   * `build` returned, or null where the module has no such memory (the caller then makes its
   * arrays in JavaScript).
   */
  function arena(build, largest, later = null) {
    const { sizes, bytes } = arenaLayout(build, largest, later)
    if (!arenaFits(bytes)) return null
    if (!block || block.bytes < bytes + 16) {
      if (block) release(block.at, block.bytes)
      const at = alloc(bytes + 16)
      block = at ? { at, bytes: bytes + 16 } : null
      if (!block) return null
    }
    // From here on nothing allocates, so the views stay on the module's memory. They are
    // not cleared: a run reuses its buffers from group to group, so it writes what it reads,
    // and a page it never writes takes no memory.
    let next = round(block.at)
    const take = (Type, n) => {
      const view = new Type(memory.buffer, next, n)
      next += round(Type.BYTES_PER_ELEMENT * n)
      return view
    }
    const out = build(take)
    scratch = Object.fromEntries(sizes.map(([name, Type, n]) => [name, take(Type, n)]))
    scratch.linear.set(srgbTables.linear)
    scratch.encoded.set(srgbTables.encoded)
    return out
  }

  const owns = (...views) => views.every((v) => v.buffer === memory.buffer) || no('arrays')
  const paramsAt = (slot) => scratch.params.byteOffset + 8 * slot
  const MAP_AT = 0,
    WIN_AT = MAP_SLOTS,
    LENS_AT = MAP_SLOTS + WIN_SLOTS,
    PHOTO_AT = MAP_SLOTS + WIN_SLOTS + LENS_SLOTS

  // The window and the affine of each of its tiles. False where a tile with a surface takes
  // the exact frame.
  function putWindow(win, grid, gp) {
    if (!owns(win.data, win.mask)) return false
    const { lo, hi, cellAff, nx, sx, sy } = win.tiles
    const { affines, params } = scratch
    if (lo.length * AFFINE_SLOTS > affines.length) return no('size')
    for (let t = 0; t < lo.length; t++) {
      const aff = gp.affine ?? cellAff?.[t]
      if (!aff) {
        if (lo[t] <= hi[t]) return no('frame')
        continue
      }
      affines.set(aff.c0, AFFINE_SLOTS * t)
      affines.set(aff.P0, AFFINE_SLOTS * t + 3)
      affines.set(aff.A, AFFINE_SLOTS * t + 6)
    }
    const { gsd, originX, originY } = grid
    params.set(
      [
        win.x0,
        win.y0,
        win.w,
        win.h,
        gsd,
        originX,
        originY,
        win.data.byteOffset,
        win.mask.byteOffset,
        affines.byteOffset,
        nx,
        sx,
        sy,
      ],
      WIN_AT,
    )
    return true
  }

  // A map's camera and depth. False where the depth is larger than the run said.
  function putMap(m, up, tol) {
    const { depth, params } = scratch
    if (m.depth.length > depth.length) return no('size')
    depth.set(m.depth)
    const { R, t, K } = m
    params.set(
      [
        ...R[0],
        ...R[1],
        ...R[2],
        ...t,
        K.fx,
        K.fy,
        K.cx,
        K.cy,
        ...cameraCentre(m),
        ...up,
        tol,
        m.width,
        m.height,
        depth.byteOffset,
        takesLoose(m) ? 1 : 0, // the kernel's runs have no cost limit
      ],
      MAP_AT,
    )
    return true
  }

  // A photo's lens and cut. False where it is one the JavaScript samples: the depth map's
  // colour, a photo read whole, a lens the module has not, a cut larger than the run said.
  function putPhoto(photo) {
    if (!photo) return no('colour')
    if (!photo.tiles) return no('whole photo')
    const lens = photo.map ? photo.map.lens : IDENTITY
    if (!lens) return no('lens')
    const { params, table } = scratch
    const bytes = photo.chunks.reduce((n, c) => n + c.byteLength, 0)
    if (bytes > scratch.photo.length || photo.tiles.length > table.length) return no('size')
    let at = 0
    for (const chunk of photo.chunks) {
      scratch.photo.set(chunk, at)
      at += CHUNK_BYTES
    }
    table.set(photo.tiles)
    params.set(lens, LENS_AT)
    if (lens.length < LENS_SLOTS) params.fill(0, LENS_AT + lens.length, LENS_AT + LENS_SLOTS)
    params.set(
      [photo.width, photo.height, scratch.photo.byteOffset, table.byteOffset, scratch.linear.byteOffset],
      PHOTO_AT,
    )
    return true
  }

  // The parts of window box [x0, x1) × [y0, y1) that map m can see, one a tile. → how many
  function putRects(win, grid, gp, m, x0, y0, x1, y1) {
    const { rects } = scratch
    let n = 0
    forTilesReaching(win, grid, m, gp.affine, x0, y0, x1, y1, (c0, r0, c1, r1) => {
      rects[4 * n] = c0
      rects[4 * n + 1] = r0
      rects[4 * n + 2] = c1
      rects[4 * n + 3] = r1
      n++
    })
    return n
  }

  const pyramidPointers = (pyr) => {
    const list = [pyr.V, pyr.EV, ...pyr.acc, pyr.M, pyr.N, pyr.E, pyr.tmp]
    if (!owns(...list)) return false
    scratch.pointers.set(list.map((v) => v.byteOffset))
    return true
  }

  return {
    memory,
    arena,

    /** → { cause: times } of what was handed back since the last call, which it forgets:
     *  lens, frame, colour (a map's own), whole photo, size (more than the run planned),
     *  arrays (not the module's). */
    takeFallbacks() {
      const out = Object.fromEntries(handedBack)
      handedBack.clear()
      return out
    },

    /** orthoMosaic.js labelFromMap. */
    label(win, grid, gp, m, mi, tol) {
      if (!owns(win.raw, win.score) || !putWindow(win, grid, gp) || !putMap(m, gp.up, tol)) return false
      const n = putRects(win, grid, gp, m, 0, 0, win.w, win.h)
      glue.label(
        paramsAt(MAP_AT),
        paramsAt(WIN_AT),
        scratch.rects.byteOffset,
        n,
        win.raw.byteOffset,
        win.score.byteOffset,
        mi,
      )
      return true
    },

    /** orthoCrops.js collectNeeds' cells: `spans` of window cells (row, first, last), `n` of
     *  them, mark the tiles of map `meta` in `marked`. */
    needs(win, grid, gp, meta, spans, n, marked, across) {
      if (!putWindow(win, grid, gp)) return false
      if (marked.length > scratch.marked.length || 3 * n > scratch.spans.length) return no('size')
      // the camera alone: nothing is read of the map's depth
      const { R, t, K, width, height } = meta
      scratch.params.set(
        [
          ...R[0],
          ...R[1],
          ...R[2],
          ...t,
          K.fx,
          K.fy,
          K.cx,
          K.cy,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
          width,
          height,
          scratch.depth.byteOffset,
        ],
        MAP_AT,
      )
      scratch.spans.set(spans.subarray(0, 3 * n))
      scratch.marked.set(marked)
      glue.needs(paramsAt(MAP_AT), paramsAt(WIN_AT), scratch.spans.byteOffset, n, scratch.marked.byteOffset, across)
      marked.set(scratch.marked.subarray(0, marked.length))
      return true
    },

    /** orthoMosaic.js chamferTo. */
    chamfer(labels, w, x0, y0, x1, y1, target, dist) {
      if (!owns(labels, dist)) return false
      glue.chamfer(labels.byteOffset, w, x0, y0, x1, y1, target, dist.byteOffset)
      return true
    },

    /** orthoMosaic.js blendFromMap; throws CutMiss as its samples do. */
    colour(win, grid, gp, m, photo, mi, tol, [x0, y0, x1, y1], seam3, gains) {
      const { raw, label: labels, dist, sums, fallback, flags } = win
      if (!owns(raw, labels, dist, sums, fallback, flags)) return false
      if (!putWindow(win, grid, gp) || !putPhoto(photo) || !putMap(m, gp.up, tol)) return false
      const miss = glue.colour(
        paramsAt(MAP_AT),
        paramsAt(WIN_AT),
        paramsAt(LENS_AT),
        paramsAt(PHOTO_AT),
        x0,
        y0,
        x1,
        y1,
        seam3,
        mi,
        ...gains,
        raw.byteOffset,
        labels.byteOffset,
        dist.byteOffset,
        sums.byteOffset,
        fallback.byteOffset,
        flags.byteOffset,
      )
      if (miss) throw new CutMiss(mi)
      return true
    },

    /** The ring of orthoPaint.js add, into `d`; throws CutMiss as its samples do. */
    ring(win, grid, gp, m, photo, mi, tol, [x0, y0, x1, y1], ring3, gains, eff, d) {
      const { dist, msums } = win
      if (!owns(eff, dist, msums, d)) return false
      if (!putWindow(win, grid, gp) || !putPhoto(photo) || !putMap(m, gp.up, tol)) return false
      const n = putRects(win, grid, gp, m, x0, y0, x1, y1)
      const miss = glue.ring(
        paramsAt(MAP_AT),
        paramsAt(WIN_AT),
        paramsAt(LENS_AT),
        paramsAt(PHOTO_AT),
        scratch.rects.byteOffset,
        n,
        x0,
        y0,
        x1 - x0,
        ring3,
        ...gains,
        eff.byteOffset,
        dist.byteOffset,
        msums.byteOffset,
        d.byteOffset,
      )
      if (miss) throw new CutMiss(mi)
      return true
    },

    /** multiband.js multibandBegin, multibandAdd and multibandFinish on `pyr`. */
    blendBegin(pyr, eff, ew, eh) {
      if (!owns(eff) || !pyramidPointers(pyr)) return false
      glue.blend_begin(scratch.pointers.byteOffset, eff.byteOffset, ew, eh, pyr.levels)
      return true
    },
    blendAdd(pyr, x0, y0, bw, bh, d, eff, ew, eh, j) {
      if (!owns(eff, d) || !pyramidPointers(pyr)) return false
      glue.blend_add(scratch.pointers.byteOffset, eff.byteOffset, d.byteOffset, ew, eh, pyr.levels, x0, y0, bw, bh, j)
      return true
    },
    blendFinish(pyr, base, ew, eh) {
      if (!owns(base) || !pyramidPointers(pyr)) return false
      glue.blend_finish(scratch.pointers.byteOffset, base.byteOffset, ew, eh, pyr.levels)
      return true
    },

    /** The blended window as labels and sRGB bytes. */
    compose(eff, base, labels, rgba, top = 1) {
      if (!owns(eff, base, labels, rgba)) return false
      glue.compose(
        eff.byteOffset,
        base.byteOffset,
        scratch.encoded.byteOffset,
        eff.length,
        HIGHLIGHT_KNEE,
        highlightWhite(top),
        top,
        labels.byteOffset,
        rgba.byteOffset,
      )
      return true
    },
  }
}
