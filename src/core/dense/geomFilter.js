// The cross-view geometric consistency filter (COLMAP's `filter` pass) over Stage A's
// depth maps: candidate views (exact frustum cull + nearest-first order), the shared
// per-reference kernel (judgeReference), the in-memory and streamed drivers, packed
// masks, the filter's knobs (filterSettings / filterConfig), its log lines and the
// Stage A progress split (geomFilterLoopShare).

import { DENSE_TUNING } from '../tuning.js'
import { DEPTHMAP_DEFAULTS, DEPTHMAP_MIN_CONSISTENT_AUTO } from '../defaults.user.js'
import { formatBytes } from './memBudget.js'
import { cameraCenter } from '../sfm/geometry.js'
import { sliceCorners, sliceMisses } from './denseGeometry.js'
import { numOpt, boolOpt } from './denseOptions.js'
import { pluralize } from '../textFormat.js'
import { localArrays } from '../bigArray.js'

// ── Candidate views for the cross-view filter (exact cull + ordering) ────────────
// Which other maps could vouch for a pixel, and which come first. The cull changes no
// verdict, only the work; the order changes one only by which views are chosen:
//
//   • CULL — exact, not a heuristic. Every valid pixel of a region lies in the frustum
//     slice {u∈[u0,u1], v∈[v0,v1], depth∈[d0,d1]} of its own camera, a convex set whose
//     8 vertices are those corners unprojected. A perspective projection maps a convex
//     set lying wholly in front of the camera onto the convex hull of its vertices'
//     images, so if those images' bounding box misses a candidate's raster, every
//     pixel's projection misses it too — the walk would `continue` past it anyway. A
//     slice not wholly in front keeps the candidate (the hull argument fails there); one
//     wholly behind drops it (camera depth is affine). The 1 px margin (CULL_MARGIN,
//     denseGeometry.js) absorbs rounding between this test and the per-pixel one.
//     Done per map, then per block: one stray
//     far depth (sky) stretches a whole map's slice over every other camera, so a
//     map-level cull alone cuts little on exactly the scenes this filter is for.
//   • ORDER — nearest camera centre first. The choice goes by it, where more maps reach a
//     reference or a block than are asked (capViews, blockCandidates), and so does the
//     in-memory filter when it asks them: agreeing views are the overlapping, i.e. nearby,
//     ones, and a pixel is asked no further once it is kept whatever the rest say. The
//     streamed filter asks the views first whose planes it still holds. The counts that
//     decide a verdict do not depend on the order in which the chosen views are asked.
const FILTER_BLOCK = 64

// Candidate views of ONE reference map: every other map its depth slice can reach,
// nearest camera first. Needs only the reference's depth (its slice corners) and the
// others' cameras — which is what lets the streamed filter pick candidates before it
// loads any of their planes. `others[ci]` needs { width, height, K, R, t }.
function referenceCandidates(ref, mi, others, centres) {
  const corners = sliceCorners(ref, 0, ref.width, 0, ref.height)
  if (!corners) return []
  const C = centres[mi]
  const dist = (ci) => Math.hypot(centres[ci][0] - C[0], centres[ci][1] - C[1], centres[ci][2] - C[2])
  const out = []
  for (let ci = 0; ci < others.length; ci++) if (ci !== mi && !sliceMisses(corners, others[ci])) out.push(ci)
  return out
    .map((ci) => [dist(ci), ci])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .map((e) => e[1])
}

// The maps `ids` in an order that keeps neighbours together: after each the nearest one left.
// The streamed filter judges in it, so that a map finds most of its views' planes kept from the
// one before.
function nearestNext(ids, centres) {
  const left = [...ids],
    out = []
  for (let at = 0; left.length;) {
    const [i] = left.splice(at, 1)
    out.push(i)
    const [x, y, z] = centres[i]
    const dist = left.map((j) => Math.hypot(centres[j][0] - x, centres[j][1] - y, centres[j][2] - z))
    at = dist.reduce((best, d, k) => (d < dist[best] ? k : best), 0)
  }
  return out
}

// Per map: the surviving candidate indices, nearest first.
export function filterCandidates(maps) {
  const centres = maps.map((m) => cameraCenter(m))
  return maps.map((m, mi) => referenceCandidates(m, mi, maps, centres))
}

// Per block of the reference map: the subset of its map-level candidates (order kept)
// that survive that block's own slice, the first `most` of them at most. Row-major blocks of
// FILTER_BLOCK px.
function blockCandidates(ref, others, mapCand, most = Infinity) {
  const bw = Math.ceil(ref.width / FILTER_BLOCK),
    bh = Math.ceil(ref.height / FILTER_BLOCK)
  const out = new Array(bw * bh)
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const ua = bx * FILTER_BLOCK,
        va = by * FILTER_BLOCK
      const corners = sliceCorners(
        ref,
        ua,
        Math.min(ref.width, ua + FILTER_BLOCK),
        va,
        Math.min(ref.height, va + FILTER_BLOCK),
      )
      const reach = corners ? mapCand.filter((ci) => !sliceMisses(corners, others[ci])) : []
      out[by * bw + bx] = Int32Array.from(reach.slice(0, most))
    }
  }
  return { bw, lists: out }
}

// Flat per-map camera parameters for the filter's allocation-free inner loop:
// R (row-major, 9) · t (3) · fx fy cx cy. Read back as the same doubles, so the
// inlined arithmetic below reproduces unprojectPixel/project bit for bit.
function camParams(m) {
  const { R, t, K } = m
  return Float64Array.of(
    R[0][0],
    R[0][1],
    R[0][2],
    R[1][0],
    R[1][1],
    R[1][2],
    R[2][0],
    R[2][1],
    R[2][2],
    t[0],
    t[1],
    t[2],
    K.fx,
    K.fy,
    K.cx,
    K.cy,
  )
}

// Share of Stage A's progress bar owned by the per-image loop (the rest is the
// cross-view filter that runs after it). Derived from what the loop has measured so
// far — elapsed ms and working pixels over `done` images, extrapolated to `total` —
// against the filter's modelled per-pixel cost. A fixed split was wrong in both
// directions: WASM PatchMatch takes minutes per image (filter ≈ 1 %), the GPU path
// seconds (filter can be most of the run). Clamped so neither phase vanishes.
export function geomFilterLoopShare({ loopMs, done, total, pxDone, usPerPx = DENSE_TUNING.geomFilterUsPerPx }) {
  if (!(done > 0) || !(loopMs > 0)) return null
  const loopEst = (loopMs / done) * total
  const filterEst = ((pxDone / done) * total * usPerPx) / 1000
  return Math.min(0.99, Math.max(0.05, loopEst / (loopEst + filterEst)))
}

// ── Cross-view geometric consistency (COLMAP's `filter` pass) ────────────────────
// Stage A is photometric only, and `filterDepthMap` above is a *neighbourhood* test —
// neither can see that a pixel's depth disagrees with what other views independently
// believe. That blind spot is what leaves sky and vegetation freckled:
//
//   • Vegetation is strongly textured, so its ZNCC is genuinely high. No cost gate can
//     ever reject a bush — cost is not measuring the thing that's wrong with it.
//   • Gradient sky / cloud correlates well at *any* depth: high NCC, arbitrary depth.
//
// Both fail only on cross-view depth disagreement. This runs COLMAP's forward–backward
// reprojection test per pixel (patch_match.cc `filter=true`):
//
//   P  = unproject(ref, u, v, d)          the reference's claim
//   p  = project(src, P)                  where the source should see it
//   P' = unproject(src, p, srcDepth(p))   what the source *actually* has there
//   e  = ‖project(ref, P') − (u,v)‖       forward–backward reprojection error, px
//
// A view counts as consistent when e ≤ maxGeomCost **and** it sees P at a
// triangulation angle ≥ minGeomAngleDeg (COLMAP's filter_min_triangulation_angle, also
// applied per view). Requiring `minConsistent` such views kills anything only one view
// believes in. The angle matters because at ~0° parallax the round trip is vacuous: a
// source next to the reference sees the same ray, so any depth — a sky pixel at an
// arbitrary distance — returns to (u,v). Without it, near-duplicate views vouched for
// sky, which then survived in the persisted maps the orthophoto uses as a z-buffer
// (fusion's own parallax gate only cleans the fused cloud). Note this samples the source's depth
// at ONE pixel, which is what makes it strict: fuseDepthMaps' own check searches a
// (2·consistencyPx+1)² window and accepts if *any* pixel there is within tolerance, so
// a noisy depth cloud (a bush) passes it by chance. That check stays as a cheap second
// line of defence; this is the one that discriminates.
//
// Also applies an absolute per-pixel photometric floor (`minNcc`, COLMAP's
// filter_min_ncc). This floor is what vets the photometry; fusion's `maxCost` is only a
// loose backstop above it.
//
// Runs across all maps at once (needs every view's depth), and zeroes rejected pixels
// in the maps themselves — so the persisted depth maps, and therefore the orthophoto
// that reuses them as a z-buffer, get the benefit too, not just the fused cloud.
//
// IMPORTANT: evidence is read from the *unfiltered* planes. Rejections are collected
// into per-map masks and applied only after every map has been tested — filtering map i
// in place would make map i+1 judge itself against already-thinned evidence, cascading
// rejections in map order (an order-dependent, irreproducible result).
//
// Cost is O(maps · candidates · px), with an early break once `minConsistent` views
// agree. Candidates are culled per block and ordered nearest-first (see
// `filterCandidates` — neither changes a verdict); walking every map in index order was
// O(maps² · px) and dominated Stage A on large sets. Pure: maps are mutated only via the
// returned planes; no I/O. `opts.cull: false` walks every map in index order — the
// reference the cull is tested against.
export function filterDepthMapsGeometric(maps, opts = {}, onLog = () => {}, hooks = {}) {
  const cfg = filterConfig(opts)
  const { onProgress } = hooks
  const nMaps = maps.length
  const checkViews = nMaps >= 2 && cfg.minConsistent > 0
  const asked = checkViews ? cfg : { ...cfg, minConsistent: 0 } // a lone map: only the correlation floor
  const params = maps.map(camParams)
  const centres = maps.map((m) => cameraCenter(m))
  const masks = maps.map((m) => new Uint8Array(m.width * m.height)) // 1 = drop
  const totals = emptyFilterTotals()
  let nCand = 0
  for (let mi = 0; mi < nMaps; mi++) {
    const m = maps[mi]
    const label = m.name ?? m.uuid?.slice(0, 8) ?? ''
    onProgress?.(mi, nMaps, label)
    const { cand, lists, need } = referencePlan(m, mi, maps, centres, asked)
    nCand += cand.length
    if (need < asked.minConsistent) totals.clampedMaps++
    const tMap = Date.now()
    const judge = judgeReference(mi, m, cand, lists, asked, need)
    cand.forEach((ci, k) => {
      judge.add(ci, maps[ci].depth, maps, params, centres)
      onProgress?.(mi + (k + 1) / (cand.length + 1), nMaps, label)
    })
    m.filterStats = judge.finish(masks[mi], totals)
    logReference(onLog, m.filterStats, label, mi, nMaps, cand.length, cfg, tMap)
  }
  if (checkViews) {
    onLog(
      `Depth filter: cross-view check over ${nMaps} maps — ${(nCand / nMaps).toFixed(1)} candidate ` +
        `views/map (of ${nMaps - 1})${cfg.cull ? ' after the frustum cull' : ''}`,
      'info',
      'Dense',
    )
  }
  // Apply now that every map has been judged against the original evidence.
  for (let mi = 0; mi < nMaps; mi++) {
    const { depth, width, height } = maps[mi]
    const mask = masks[mi]
    for (let k = 0; k < width * height; k++) if (mask[k]) depth[k] = 0
  }
  logFilterTotals(onLog, totals, nMaps, cfg)
  return totals
}

/**
 * Depth planes by map index, the last used kept for the next reader: before a read, planes are
 * evicted, least recently used first, until the incoming one fits, so no more than `bytes`, or
 * one plane, is ever held. `load(i)` reads map i's plane, a Float32Array; `sizeOf(i)` its
 * bytes, before the read.
 * → { has(i), get(i), loads, hits, peak (bytes) }
 */
export function createPlaneCache({ bytes, load, sizeOf }) {
  const planes = new Map() // i → depth plane, in use order (least recently used first)
  let held = 0
  const cache = {
    loads: 0,
    hits: 0,
    peak: 0,
    has: (i) => planes.has(i),
    async get(i) {
      const hit = planes.get(i)
      if (hit) {
        cache.hits++
        planes.delete(i)
        planes.set(i, hit)
        return hit
      }
      const incoming = sizeOf(i)
      for (const [k, plane] of planes) {
        if (held + incoming <= bytes) break
        planes.delete(k)
        held -= plane.byteLength
      }
      const plane = await load(i)
      cache.loads++
      planes.set(i, plane)
      held += plane.byteLength
      if (held > cache.peak) cache.peak = held
      return plane
    },
  }
  return cache
}

/**
 * The same cross-view filter over maps that are NOT all in memory — the path that
 * lets Stage A scale past the number of maps one worker can hold.
 * Verdicts are identical to filterDepthMapsGeometric: the per-reference kernel is
 * shared, and every map is judged against UNFILTERED planes (each is read as stored;
 * nothing is written until every map has been judged).
 *
 * metas[i]: { uuid, name, width, height, K, R, t, tieNear? } — no planes.
 * io.loadReference(i) → { depth, cost } (unfiltered); io.loadDepth(i) → depth plane.
 * A reference asks its candidates one after another (judgeReference), so one candidate plane is
 * in use beside the reference and 4 B/px of counts. The planes last used are kept for the next
 * reference within `cacheBytes` (createPlaneCache), which is the nearest one left (nearestNext),
 * and a reference asks the kept ones first: asked in their own order, a cache smaller than the
 * candidates would drop each before its turn.
 * `opts.refs` (indices) judges only those references — every reference is judged
 * against the same unfiltered planes, so disjoint subsets run in parallel workers give
 * exactly the full run's verdicts; `opts.summaryLogs: false` leaves the run-level log
 * lines to the caller that merges them (`logFilterTotals`).
 * Returns { masks: Uint8Array per map (bit-packed, 1 = drop), stats: per map, totals,
 * loads, hits, nCand, peakCached } (masks/stats only at the judged indices; peakCached
 * is the cache's high-water mark in bytes).
 */
export async function filterDepthMapsGeometricStreamed(metas, io, opts = {}, onLog = () => {}, hooks = {}) {
  const cfg = filterConfig(opts)
  const { onProgress } = hooks
  const cacheBytes = opts.cacheBytes ?? 512 * 1024 ** 2
  const nMaps = metas.length
  const checkViews = nMaps >= 2 && cfg.minConsistent > 0
  const asked = checkViews ? cfg : { ...cfg, minConsistent: 0 } // a lone map: only the correlation floor
  const params = metas.map(camParams)
  const centres = metas.map((m) => cameraCenter(m))
  // A candidate's depth plane is Float32, width × height.
  const cache = createPlaneCache({
    bytes: cacheBytes,
    load: (ci) => io.loadDepth(ci),
    sizeOf: (ci) => 4 * metas[ci].width * metas[ci].height,
  })
  const masks = new Array(nMaps),
    stats = new Array(nMaps)
  const totals = emptyFilterTotals()
  let nCand = 0
  const refs = nearestNext(opts.refs ?? metas.map((_, i) => i), centres)
  for (let k = 0; k < refs.length; k++) {
    const mi = refs[k]
    const meta = metas[mi]
    const label = meta.name ?? meta.uuid?.slice(0, 8) ?? ''
    onProgress?.(k, refs.length, label)
    const { depth, cost } = await io.loadReference(mi)
    const ref = { ...meta, depth, cost }
    const { cand, lists, need } = referencePlan(ref, mi, metas, centres, asked)
    nCand += cand.length
    if (need < asked.minConsistent) totals.clampedMaps++
    const mask = new Uint8Array(meta.width * meta.height)
    const tMap = Date.now()
    const judge = judgeReference(mi, ref, cand, lists, asked, need)
    // The planes at hand first, and the nearest view last, whose plane is then kept for the next
    // reference: the verdict does not depend on the order.
    const far = cand.toReversed()
    const order = [...far.filter((ci) => cache.has(ci)), ...far.filter((ci) => !cache.has(ci))]
    for (let j = 0; j < order.length; j++) {
      judge.add(order[j], await cache.get(order[j]), metas, params, centres)
      onProgress?.(k + (j + 1) / (order.length + 1), refs.length, label)
    }
    stats[mi] = judge.finish(mask, totals)
    logReference(onLog, stats[mi], label, mi, nMaps, cand.length, cfg, tMap)
    masks[mi] = packBits(mask)
  }
  if (opts.summaryLogs !== false) {
    if (checkViews)
      logFilterCache(onLog, { nMaps, nCand, loads: cache.loads, hits: cache.hits, cacheBytes, cull: cfg.cull })
    logFilterTotals(onLog, totals, nMaps, cfg)
  }
  return { masks, stats, totals, loads: cache.loads, hits: cache.hits, nCand, peakCached: cache.peak }
}

// The streamed filter's candidate/cache line, for one run or the merge of several.
export function logFilterCache(onLog, { nMaps, nCand, loads, hits, cacheBytes, cull = true, workers = 1 }) {
  onLog(
    `Depth filter: cross-view check over ${nMaps} maps — ${(nCand / nMaps).toFixed(1)} candidate ` +
      `views/map (of ${nMaps - 1})${cull ? ' after the frustum cull' : ''}; ` +
      `${loads} plane reads, ${hits} cache hits (≤${formatBytes(cacheBytes)} cache${workers > 1 ? ` per worker, ${workers} workers` : ''})`,
    'info',
    'Dense',
  )
}

/** Zero the pixels a packed filter mask drops, in place. */
export function applyPackedMask(depth, packed) {
  for (let k = 0; k < depth.length; k++) if (packed[k >> 3] & (1 << (k & 7))) depth[k] = 0
  return depth
}

function packBits(mask) {
  const out = new Uint8Array((mask.length + 7) >> 3)
  for (let k = 0; k < mask.length; k++) if (mask[k]) out[k >> 3] |= 1 << (k & 7)
  return out
}

// The consistent views "auto" (a blank field) means for a project's scene type:
// DEPTHMAP_MIN_CONSISTENT_AUTO, the aerial value for an unknown type.
export function autoMinConsistent(sceneType) {
  return DEPTHMAP_MIN_CONSISTENT_AUTO[sceneType] ?? DEPTHMAP_MIN_CONSISTENT_AUTO.aerial
}

// The values of "Ground seen by two photos" (DEPTHMAP_DEFAULTS.twoPhotoDepths).
export const TWO_PHOTO_DEPTHS = ['all', 'joined', 'none']

// The cross-view filter's knobs from the depth-map settings (DEPTHMAP_DEFAULTS for the
// unset, blank or out-of-range ones) — shared by the worker op and the store that merges
// a split run. minConsistent 0 is the documented "off" (NCC floor only); blank is auto,
// by `settings.sceneType` (autoMinConsistent).
export function filterSettings(settings = {}) {
  return {
    maxGeomCost: numOpt(settings.maxGeomCost, DEPTHMAP_DEFAULTS.maxGeomCost, { positive: true }),
    minConsistent: numOpt(settings.minConsistent, autoMinConsistent(settings.sceneType), { int: true, min: 0 }),
    minNcc: numOpt(settings.minNcc, DEPTHMAP_DEFAULTS.minNcc, { min: -1, max: 1 }),
    minGeomAngleDeg: numOpt(settings.minGeomAngleDeg, DEPTHMAP_DEFAULTS.minGeomAngleDeg, { min: 0, max: 90 }),
    twoPhotoDepths: TWO_PHOTO_DEPTHS.includes(settings.twoPhotoDepths)
      ? settings.twoPhotoDepths
      : DEPTHMAP_DEFAULTS.twoPhotoDepths,
    viewsByPlace: boolOpt(settings.viewsByPlace, false),
  }
}

// The most views one of `n` maps is judged against with these settings (depthSplit.js
// filterSplit keeps no more planes than that).
export function filterViewsAtMost(n, settings = {}) {
  const { maxViews, mapViews } = filterConfig(settings)
  return maxViews > 0 ? Math.min(n - 1, mapViews) : n - 1
}

export function filterConfig(opts = {}) {
  const { minNcc, maxGeomCost, minConsistent, minGeomAngleDeg, twoPhotoDepths, viewsByPlace } = filterSettings(opts)
  const cull = boolOpt(opts.cull, true)
  // At most this many candidate views, the nearest cameras first (0 = every view that
  // overlaps it), per reference or, with `viewsByPlace`, per block of it, out of its first
  // `mapViews`: see DENSE_TUNING.filterMaxViews and filterMapViews.
  const maxViews = numOpt(opts.maxViews, DENSE_TUNING.filterMaxViews, { int: true, min: 0 })
  const mapViews = viewsByPlace ? numOpt(opts.mapViews, DENSE_TUNING.filterMapViews, { int: true, min: 1 }) : maxViews
  // Where only one other view sees a pixel at all, one agreeing view is enough
  // (DENSE_TUNING.filterTwoPhotoStereo).
  const twoPhotoStereo = twoPhotoDepths !== 'none' && boolOpt(opts.twoPhotoStereo, DENSE_TUNING.filterTwoPhotoStereo)
  // What one agreeing view keeps stays only where it connects to surer ground (keepConnected).
  const connect =
    twoPhotoStereo && twoPhotoDepths === 'joined'
      ? {
          reach: DENSE_TUNING.filterTwoPhotoReachPx,
          step: DENSE_TUNING.filterTwoPhotoStep,
          minConfirmed: DENSE_TUNING.filterTwoPhotoMinConfirmed,
        }
      : null
  // A pixel more views see through than confirm is dropped (DENSE_TUNING.filterFreeSpace).
  const freeSpace = boolOpt(opts.freeSpace, DENSE_TUNING.filterFreeSpace)
  return {
    minNcc,
    maxViews,
    viewsByPlace,
    mapViews,
    twoPhotoStereo,
    connect,
    freeSpace,
    freeSpaceRatio: 1 + DENSE_TUNING.freeSpaceRelTol,
    maxGeomCost,
    minConsistent,
    minGeomAngleDeg,
    cull,
    maxCostGate: 1 - minNcc, // ZNCC ncc ≥ minNcc  ⇔  cost ≤ 1 − minNcc
    angleOn: minGeomAngleDeg > 0,
    cosMinAngle: Math.cos((minGeomAngleDeg * Math.PI) / 180),
  }
}

// The filter's run totals, zeroed (`clampedMaps`: references whose required view
// count was lowered by requiredConsistentViews). Summed key by key when a split run
// is merged.
export function emptyFilterTotals() {
  return {
    considered: 0,
    kept: 0,
    lowNcc: 0,
    inconsistent: 0,
    lowParallax: 0,
    freeSpace: 0,
    unconnected: 0,
    spared: 0,
    clampedMaps: 0,
  }
}

// How many agreeing views one reference needs: `minConsistent`, but never more than
// the other views that overlap it at all (its frustum-cull candidates). Otherwise a
// two-image project — or an image at the survey's edge that overlaps one neighbour —
// has at most 1 possible witness, every pixel fails the default 2 and the depth maps
// come out empty. Clamped per reference, not per pixel or block, so a reference with
// many overlapping views keeps the full requirement everywhere (an edge strip only one
// of them sees is still dropped). Floor 1: a reference nothing overlaps keeps failing
// rather than passing unchecked. 0 stays 0 (the check is off).
export function requiredConsistentViews(minConsistent, nOverlapping) {
  if (!(minConsistent > 0)) return minConsistent
  return Math.min(minConsistent, Math.max(1, nOverlapping))
}

// Which views a reference is checked against, map level and per 64 px block, and how
// many of them must agree (`need`). A lone map has no cross-view evidence — the test
// is meaningless, not "everything fails". `need` is taken from the culled candidate
// count also when the cull is off, so the cull still never changes a verdict.
// The `cfg.mapViews` candidates a reference is judged against: the nearest cameras
// whose baseline gives at least the filter's parallax at the reference's median depth
// first (nearer views see the same surface most alike), then the nearest of the rest.
// Plain nearest-first would pick the views that can vouch for nothing: cameras at
// almost the reference's own position (the three cameras of one aerial station).
// Of these each block asks the first `cfg.maxViews` that reach it. The cameras nearest to the
// reference's own see its middle, but few of them see its edges: twelve for the whole map
// left a pixel there with two or three views, so two chance matches kept a point in the air
// that twenty others see past.
function capViews(ref, mi, cand, centres, cfg) {
  const step = Math.max(1, Math.floor(ref.depth.length / 4096))
  const sample = []
  for (let k = 0; k < ref.depth.length; k += step) if (ref.depth[k] > 0) sample.push(ref.depth[k])
  sample.sort((a, b) => a - b)
  const depth = sample.length ? sample[sample.length >> 1] : 0
  const C = centres[mi]
  const minBase = cfg.angleOn && depth > 0 ? 2 * depth * Math.tan((cfg.minGeomAngleDeg * Math.PI) / 360) : 0
  const base = (ci) => Math.hypot(centres[ci][0] - C[0], centres[ci][1] - C[1], centres[ci][2] - C[2])
  const wide = cand.filter((ci) => base(ci) >= minBase)
  const narrow = cand.filter((ci) => base(ci) < minBase)
  return [...wide, ...narrow].slice(0, cfg.mapViews)
}

function referencePlan(ref, mi, others, centres, cfg) {
  if (!(cfg.minConsistent > 0)) return { cand: [], lists: null, need: 0 }
  const all = referenceCandidates(ref, mi, others, centres)
  const capped = cfg.maxViews > 0 && all.length > cfg.maxViews
  const culled = capped ? capViews(ref, mi, all, centres, cfg) : all
  const need = requiredConsistentViews(cfg.minConsistent, culled.length)
  if (!cfg.cull) return { cand: others.map((_, ci) => ci).filter((ci) => ci !== mi), lists: null, need }
  if (!(capped && cfg.viewsByPlace)) return { cand: culled, lists: blockCandidates(ref, others, culled), need }
  const lists = blockCandidates(ref, others, culled, cfg.maxViews)
  // A view that no block asks is not read.
  const asked = new Set(lists.lists.flatMap((l) => [...l]))
  return { cand: culled.filter((ci) => asked.has(ci)), lists, need }
}

// Math.hypot(x, y) > limit, asked of it only where the sum of the squares, which is within a
// few ulps of the true one and many times faster, does not settle it. `limit` > 0 and
// `near` = limit²·(1 − 1e-12).
export const fartherThan = (x, y, limit, near) => {
  const squares = x * x + y * y
  return !(squares < near) && (squares > near * (1 + 3e-12) || Math.hypot(x, y) > limit)
}
export const nearSquare = (limit) => limit * limit * (1 - 1e-12)

// In a map's mask: kept, but only because one agreeing view is enough where one other photo
// sees the point (the two-photo rule below).
const TWO_PHOTOS = 2
// The rule applies where a map asks for two views at most. Where it asks for more, ground that
// exactly two other photos see is dropped beside the two-photo ground, which would then have
// nothing left to connect to.
const connectionFor = (cfg, minConsistent) => (minConsistent <= 2 ? cfg.connect : null)
// One agreeing view is short of the two that the run asks for, also in a map that overlaps only
// one other and so asks for no more (requiredConsistentViews).
const twoPhotosAlone = (cfg, agree) => agree < Math.min(2, cfg.minConsistent)

// Of the pixels of a map marked TWO_PHOTOS, those that do not connect to a pixel kept by the
// views the map asks for are dropped (mask 1), the others kept (mask 0). Connected: within
// `reach` px of a kept pixel whose depth is within `step` of its own, directly or through other
// such pixels. A map whose surer pixels are less than `minConfirmed` of those it keeps is
// spared: two photos alone cover most of it, and there is little to connect to. There all of
// them count as surer ground but those nearer than `tieNear`, the near end of the tie points'
// range where the search went nearer: no tie point speaks for a surface there and no third
// photo tells it from a chance match, so it has to continue what lies inside the range.
// → { dropped (pixels), spared (1 or 0) }. The result does not depend on the order the pixels
// are walked in.
function keepConnected({ width: w, height: h, depth, tieNear = 0 }, mask, { reach, step, minConfirmed }) {
  let weak = 0,
    confirmed = 0
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === TWO_PHOTOS) weak++
    else if (!mask[i] && depth[i] > 0) confirmed++
  }
  if (!weak) return { dropped: 0, spared: 0 }
  const spared = confirmed < minConfirmed * (confirmed + weak)
  if (spared)
    for (let i = 0; i < mask.length; i++)
      if (mask[i] === TWO_PHOTOS && depth[i] >= tieNear) {
        mask[i] = 0
        weak--
      }
  let dropped = 0
  if (weak) {
    const [queue] = localArrays([[Int32Array, weak]])
    let tail = 0
    // Calls `found(j)` for the pixels within reach of i, until it answers true.
    const around = (i, found) => {
      const x = i % w,
        y = (i - x) / w
      for (let v = Math.max(0, y - reach); v <= Math.min(h - 1, y + reach); v++)
        for (let u = Math.max(0, x - reach); u <= Math.min(w - 1, x + reach); u++) if (found(v * w + u)) return
    }
    // A pixel marked TWO_PHOTOS that continues one already kept (`from`) is kept too.
    const join = (i, from) => {
      if (mask[i] !== TWO_PHOTOS || Math.abs(depth[i] - depth[from]) > step * depth[from]) return false
      mask[i] = 0
      queue[tail++] = i
      return true
    }
    for (let i = 0; i < mask.length; i++)
      if (mask[i] === TWO_PHOTOS) around(i, (j) => !mask[j] && depth[j] > 0 && join(i, j))
    for (let head = 0; head < tail; head++) around(queue[head], (j) => (join(j, queue[head]), false))
    for (let i = 0; i < mask.length; i++)
      if (mask[i] === TWO_PHOTOS) {
        mask[i] = 1
        dropped++
      }
  }
  return { dropped, spared: spared ? 1 : 0 }
}

// The connection rule over one judged map: applied to its mask and counted into `totals`.
// → the pixels it dropped.
function connectMap(map, mask, connect, totals) {
  if (!connect) return 0
  const { dropped, spared } = keepConnected(map, mask, connect)
  totals.kept -= dropped
  totals.unconnected += dropped
  totals.spared += spared
  return dropped
}

// The four counts of a pixel in one word, a byte each: the views that agree, that round-trip but
// at too little parallax, that can see it at enough parallax, and that see past it.
const AGREE = 0,
  FLAT = 8,
  SEEN = 16,
  FREE = 24
const votesFor = (n, count) => (n >>> count) & 255
// One more of a count, which stops at 255, past any requirement.
const tally = (n, count) => (votesFor(n, count) < 255 ? (n + (1 << count)) | 0 : n)

// The verdict on every pixel of one reference map: the filter's whole kernel, shared by the
// in-memory and the streamed filter and the judgement of filled depths. The candidate views
// are asked one after another, so one candidate plane is in use at a time. Per pixel it counts
// the views that agree, that round-trip but at too little parallax (`flat`: they decide only
// which bucket a rejected pixel is reported in), that can see it at enough parallax (`seen`)
// and that see past it (`free`: their own surface lies beyond it and does not round-trip, so
// it floats in space they saw empty). finish() decides each pixel from its counts, which do
// not depend on the order of the views. A pixel is asked no further once it is kept whatever
// the views left say: enough agree, and more than could ever see through it. The counts
// saturate at 255, past any requirement.
// `plan`: the views of each block (blockCandidates), or null: every block has all of `cand`.
// `witness` (Uint8Array, or null) is set where a view says something about the depth: at
// enough parallax it agrees, or it sees past.
// → { add(ci, plane: view ci's UNFILTERED depths, others, params, centres),
//     finish(mask: 1 = drop, totals) → the map's own counts }
function judgeReference(mi, ref, cand, plan, cfg, minConsistent, witness = null) {
  const { width: w, height: h, depth, cost } = ref
  const { maxCostGate, maxGeomCost, angleOn, cosMinAngle, twoPhotoStereo, freeSpace, freeSpaceRatio } = cfg
  const connect = connectionFor(cfg, minConsistent)
  const bw = plan ? plan.bw : Math.ceil(w / FILTER_BLOCK),
    bh = Math.ceil(h / FILTER_BLOCK)
  const lists = plan?.lists ?? new Array(bw * bh).fill(cand)
  const left = Uint16Array.from(lists, (list) => list.length) // views not asked yet, per block
  // As numbers of a typed array, which the loop over the pixels reads without unboxing them.
  const limits = Float64Array.of(maxCostGate, maxGeomCost, nearSquare(maxGeomCost), cosMinAngle, freeSpaceRatio)
  const [votes] = localArrays([[Int32Array, w * h]]) // per pixel, a byte for each count
  const rayX = Float64Array.from({ length: w }, (_, u) => (u - ref.K.cx) / ref.K.fx)
  return {
    add(ci, dm, others, params, centres) {
      // The two cameras, unpacked once (see camParams), one number at a time: taken apart as a
      // list they stay boxed, which slows the loop below.
      const m = params[mi],
        c = params[ci]
      const mR00 = m[0],
        mR01 = m[1],
        mR02 = m[2],
        mR10 = m[3],
        mR11 = m[4],
        mR12 = m[5],
        mR20 = m[6],
        mR21 = m[7],
        mR22 = m[8],
        mt0 = m[9],
        mt1 = m[10],
        mt2 = m[11],
        mfx = m[12],
        mfy = m[13],
        mcx = m[14],
        mcy = m[15]
      const cR00 = c[0],
        cR01 = c[1],
        cR02 = c[2],
        cR10 = c[3],
        cR11 = c[4],
        cR12 = c[5],
        cR20 = c[6],
        cR21 = c[7],
        cR22 = c[8],
        ct0 = c[9],
        ct1 = c[10],
        ct2 = c[11],
        cfx = c[12],
        cfy = c[13],
        ccx = c[14],
        ccy = c[15]
      const mC = centres[mi],
        cC = centres[ci]
      const mCx = mC[0],
        mCy = mC[1],
        mCz = mC[2],
        cCx = cC[0],
        cCy = cC[1],
        cCz = cC[2]
      const { width: cw, height: ch } = others[ci]
      const gate = limits[0],
        farther = limits[1],
        near = limits[2],
        cosMin = limits[3],
        past = limits[4]
      // From here on every neighbour of a place in the source's frame is inside it.
      const cu1 = cw - 1,
        cv1 = ch - 1
      for (let b = 0; b < lists.length; b++) {
        if (!lists[b].includes(ci)) continue
        const rest = left[b]-- // the views the block has not asked yet, this one included
        const u0 = (b % bw) * FILTER_BLOCK,
          v0 = Math.floor(b / bw) * FILTER_BLOCK
        const u1 = Math.min(w, u0 + FILTER_BLOCK),
          v1 = Math.min(h, v0 + FILTER_BLOCK)
        for (let v = v0; v < v1; v++) {
          const rayY = (v - mcy) / mfy
          for (let u = u0; u < u1; u++) {
            const idx = v * w + u
            const d = depth[idx]
            if (!(d > 0) || cost[idx] > gate) continue // a hole, or dropped for its correlation
            const n = votes[idx]
            const agreed = votesFor(n, AGREE)
            if (agreed >= minConsistent && (!freeSpace || agreed > votesFor(n, FREE) + rest)) continue
            // P = unprojectPixel(m, u, v, d), inlined (same arithmetic, no allocation).
            const ax = rayX[u] * d - mt0,
              ay = rayY * d - mt1,
              az = d - mt2
            const Px = mR00 * ax + mR10 * ay + mR20 * az
            const Py = mR01 * ax + mR11 * ay + mR21 * az
            const Pz = mR02 * ax + mR12 * ay + mR22 * az
            // p = project(c, P)
            const zc = cR20 * Px + cR21 * Py + cR22 * Pz + ct2
            if (!(zc > 1e-9)) continue // behind the source camera
            const xc = cR00 * Px + cR01 * Py + cR02 * Pz + ct0
            const yc = cR10 * Px + cR11 * Py + cR12 * Pz + ct1
            // The exact projection (fu, fv): the round trip starts there, as PatchMatch's
            // geometric pass does (mvs.rs). From the rounded pixel's centre a view at another
            // GSD lands up to half a source pixel off, which at 2× the reference's pixel
            // size alone uses up the 1 px tolerance on an exact plane.
            const fu = cfx * (xc / zc) + ccx,
              fv = cfy * (yc / zc) + ccy
            // Its depth at (fu, fv): bilinear in inverse depth (linear across a plane, as
            // fusion.js depthAt) where the four neighbours have one, else the nearest pixel's.
            let od
            if (fu >= 0 && fv >= 0 && fu < cu1 && fv < cv1) {
              const x0 = fu | 0,
                y0 = fv | 0
              const i0 = y0 * cw + x0
              const d00 = dm[i0],
                d10 = dm[i0 + 1],
                d01 = dm[i0 + cw],
                d11 = dm[i0 + cw + 1]
              const tx = fu - x0,
                ty = fv - y0
              od =
                d00 > 0 && d10 > 0 && d01 > 0 && d11 > 0
                  ? 1 / (((1 - tx) * (1 - ty)) / d00 + (tx * (1 - ty)) / d10 + ((1 - tx) * ty) / d01 + (tx * ty) / d11)
                  : dm[Math.round(fv) * cw + Math.round(fu)]
            } else {
              const cu = Math.round(fu),
                cv = Math.round(fv)
              if (cu < 0 || cu >= cw || cv < 0 || cv >= ch) continue
              od = dm[cv * cw + cu]
            }
            // Parallax between the two rays to P: a view at too little of it cannot vouch.
            let lowParallax = false
            if (angleOn) {
              const rx = mCx - Px,
                ry = mCy - Py,
                rz = mCz - Pz
              const rr = rx * rx + ry * ry + rz * rz
              const sx = cCx - Px,
                sy = cCy - Py,
                sz = cCz - Pz
              const ss = sx * sx + sy * sy + sz * sz
              lowParallax = rx * sx + ry * sy + rz * sz > cosMin * Math.sqrt(rr * ss)
            }
            const saw = lowParallax ? n : tally(n, SEEN)
            votes[idx] = saw
            if (!(od > 0)) continue // source has no depth here — no evidence either way
            // The source's own surface point there. If the source is looking at something
            // else entirely (occluder, or noise), the round trip lands far from (u,v) and
            // this view simply doesn't vouch for the pixel.
            // P2 = unprojectPixel(c, fu, fv, od)
            const bx = ((fu - ccx) / cfx) * od - ct0,
              by = ((fv - ccy) / cfy) * od - ct1,
              bz = od - ct2
            const Qx = cR00 * bx + cR10 * by + cR20 * bz
            const Qy = cR01 * bx + cR11 * by + cR21 * bz
            const Qz = cR02 * bx + cR12 * by + cR22 * bz
            // q = project(m, P2)
            const qz = mR20 * Qx + mR21 * Qy + mR22 * Qz + mt2
            if (!(qz > 1e-9)) continue
            const qx = mR00 * Qx + mR01 * Qy + mR02 * Qz + mt0
            const qy = mR10 * Qx + mR11 * Qy + mR12 * Qz + mt1
            if (fartherThan(mfx * (qx / qz) + mcx - u, mfy * (qy / qz) + mcy - v, farther, near)) {
              if (!(od > zc * past)) continue // something nearer there: no evidence either way
              if (freeSpace) votes[idx] = tally(saw, FREE)
            } else votes[idx] = tally(saw, lowParallax ? FLAT : AGREE)
            if (witness && !lowParallax) witness[idx] = 1
          }
        }
      }
    },
    finish(mask, totals) {
      let considered = 0,
        lowNcc = 0,
        inconsistent = 0,
        lowParallax = 0,
        seenThrough = 0
      for (let idx = 0; idx < w * h; idx++) {
        if (!(depth[idx] > 0)) continue
        considered++
        totals.considered++
        if (cost[idx] > maxCostGate) {
          mask[idx] = 1
          totals.lowNcc++
          lowNcc++
          continue
        }
        const n = votes[idx]
        const agree = votesFor(n, AGREE),
          flat = votesFor(n, FLAT),
          seen = votesFor(n, SEEN),
          free = votesFor(n, FREE)
        // Two-photo stereo: where only one other view can see the pixel at all, its agreement is
        // all the evidence there is, and asking for two would drop every pixel of the ground only
        // two photos cover (half of a 60 / 20 % film block). Where two or more other views see it,
        // the full requirement holds. (`seen` is complete wherever it matters: a pixel is asked no
        // further only once it is kept.)
        const needHere = twoPhotoStereo && seen <= 1 ? Math.min(1, minConsistent) : minConsistent
        if (agree < needHere) {
          mask[idx] = 1
          // Would have passed on views that only lacked parallax: reported as such.
          if (agree + flat >= needHere) {
            totals.lowParallax++
            lowParallax++
          } else {
            totals.inconsistent++
            inconsistent++
          }
          continue
        }
        // Seen through by more views than confirm it: a floater (Merrell et al. 2007).
        if (freeSpace && free > agree) {
          mask[idx] = 1
          totals.freeSpace++
          seenThrough++
          continue
        }
        if (connect && twoPhotosAlone(cfg, agree)) mask[idx] = TWO_PHOTOS
        totals.kept++
      }
      const unconnected = connectMap(ref, mask, connect, totals)
      const kept = considered - lowNcc - inconsistent - lowParallax - seenThrough - unconnected
      return {
        unconnected,
        considered,
        lowNcc,
        inconsistent,
        lowParallax,
        freeSpace: seenThrough,
        kept,
        keptPct: considered ? (100 * kept) / considered : 0,
      }
    },
  }
}

/**
 * The filled depths of map `mi` (flatFill.js) that the other maps do not allow. A filled depth
 * passes the judgement of a measured one, against the measured depths of the other maps. Where
 * no other map says anything about it (at enough parallax none agrees with it or sees past it),
 * it stays where the filled depths of another map agree with it, so that the planes of two
 * photos say the same; a point that only one photo has anything for is dropped. A filled depth
 * is never evidence for a measured one.
 *
 * The other maps are asked one at a time, so one measured plane of theirs is in use beside this
 * map's own, whatever their number (fillJudgeBytes, flatFill.js).
 *
 * `metas`: the cameras of all maps; `filled`: map mi's filled depths, 0 elsewhere;
 * `io.measured(i)` → map i's measured depth plane (may be a promise); `io.filled(i)` → map i's
 * filled depths as `filled`, or null where it has none; `opts`: the filter's (filterSettings).
 * → Uint8Array, 1 = drop.
 */
export async function judgeFilledDepths(mi, metas, filled, io, opts = {}) {
  // A filled depth stands or falls by the views at its own point.
  const cfg = { ...filterConfig(opts), connect: null }
  const meta = metas[mi]
  const pixels = meta.width * meta.height
  const drop = new Uint8Array(pixels)
  // Without the cross-view check measured depths are not judged either.
  if (!(metas.length >= 2 && cfg.minConsistent > 0)) return drop
  const params = metas.map(camParams),
    centres = metas.map((m) => cameraCenter(m))
  // A filled depth has no correlation, so the correlation floor does not apply to it.
  const ref = { ...meta, depth: filled, cost: new Uint8Array(pixels) }
  const { cand, lists, need } = referencePlan(ref, mi, metas, centres, cfg)
  const witness = new Uint8Array(pixels),
    agreed = new Uint8Array(pixels)
  const measured = judgeReference(mi, ref, cand, lists, cfg, need, witness)
  const agreement = { ...cfg, freeSpace: false }
  for (const ci of cand) {
    measured.add(ci, await io.measured(ci), metas, params, centres)
    const other = io.filled(ci)
    if (!other) continue
    // Whether this map's fill agrees, pixel by pixel.
    const mask = new Uint8Array(pixels)
    const judge = judgeReference(mi, ref, [ci], null, agreement, 1)
    judge.add(ci, other, metas, params, centres)
    judge.finish(mask, emptyFilterTotals())
    for (let i = 0; i < pixels; i++) if (filled[i] > 0 && !mask[i]) agreed[i] = 1
  }
  measured.finish(drop, emptyFilterTotals())
  for (let i = 0; i < pixels; i++) if (filled[i] > 0 && !witness[i]) drop[i] = agreed[i] ? 0 : 1
  return drop
}

// Debug, one line per map (docs/conventions.md ▸ The console): the run's progress bar
// shows the pass moving, and its summary line is at info.
function logReference(onLog, s, label, mi, nMaps, nCand, cfg, tMap) {
  onLog(
    `Depth filter: ${label || '?'} (${mi + 1}/${nMaps}) — kept ${s.keptPct.toFixed(1)}%; ` +
      `dropped ${s.lowNcc} of low correlation, ${s.inconsistent} inconsistent` +
      `${cfg.angleOn ? `, ${s.lowParallax} low-parallax` : ''}` +
      `${cfg.freeSpace ? `, ${s.freeSpace ?? 0} seen through` : ''}` +
      `${cfg.connect ? `, ${s.unconnected} of two photos alone` : ''} px; ${nCand} candidate views, ` +
      `${((Date.now() - tMap) / 1000).toFixed(1)}s`,
    'debug',
    'Dense',
  )
}

export function logFilterTotals(onLog, t, nMaps, cfg) {
  const pct = (n) => ((100 * n) / Math.max(1, t.considered)).toFixed(1)
  if (nMaps < 2) {
    onLog(
      `Depth filter: only ${nMaps} map — cross-view check skipped, only the correlation floor applies`,
      'warn',
      'Dense',
    )
  }
  if (t.clampedMaps > 0) {
    onLog(
      `Depth filter: ${t.clampedMaps} of ${pluralize(nMaps, 'map')} ${t.clampedMaps === 1 ? 'overlaps' : 'overlap'} fewer than ${cfg.minConsistent} other views — ` +
        'Consistent views lowered to the number they overlap (at least 1) for those maps',
      'info',
      'Dense',
    )
  }
  if (t.spared > 0) {
    onLog(
      `Depth filter: ${t.spared} of ${pluralize(nMaps, 'map')} ${t.spared === 1 ? 'keeps' : 'keep'} every depth two photos ` +
        'agree on, but what stands alone above the tie points, as two photos alone cover most of its ground',
      'info',
      'Dense',
    )
  }
  onLog(
    `Depth filter: ${t.considered} px with depth → ${t.kept} kept (${pct(t.kept)}%); dropped ` +
      `${t.lowNcc} with correlation < ${cfg.minNcc} (${pct(t.lowNcc)}%), ` +
      `${t.inconsistent} <${cfg.minConsistent} consistent views @${cfg.maxGeomCost}px (${pct(t.inconsistent)}%)` +
      `${cfg.angleOn ? `, ${t.lowParallax} consistent only at <${cfg.minGeomAngleDeg}° parallax (${pct(t.lowParallax)}%)` : ''}` +
      `${cfg.freeSpace ? `, ${t.freeSpace ?? 0} seen through by more views than confirm them (${pct(t.freeSpace ?? 0)}%)` : ''}` +
      `${cfg.connect ? `, ${t.unconnected} that two photos alone see, apart from surer ground (${pct(t.unconnected)}%)` : ''}`,
    'info',
    'Dense',
  )
}
