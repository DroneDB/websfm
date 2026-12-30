// A finished depth map made ready to hand on (Dense Stage A): the pixels no source
// measured and the speckles dropped, the mask applied, its colours and preview PNG made,
// and its log line. Moved from workers/ops/dense.js (R2).

import { filterDepthMapChunked } from '../../core/dense/mvs.js'
import { isOct, encodeOctNormals } from '../../core/dense/octNormals.js'
import { FISHEYE_DENSE_MAX_DEG } from '../../core/products/undistort.js'
import { costStats } from '../../core/dense/costStats.js'
import { serializeDepthMap, FILLED_COST } from '../../core/dense/depthMapCodec.js'
import { rgbFromChannel, rgbFromRgba, depthToPng } from './depthRasters.js'
import { sharedArrays, transferList } from '../../core/bigArray.js'

// The finished map's planes (depth, cost, octahedral normals, colours) in one shared
// WebAssembly memory (core/bigArray.js), for a run with `wasmPlanes`: posted to the page
// uncopied and held outside the tab's ArrayBuffer pool on both sides. Plain arrays where
// the page cannot share memory (sharedArrays falls back).
function sharedPlanes(n, withNormals) {
  const specs = [
    [Float32Array, n],
    [Float32Array, n],
    [Uint8Array, 3 * n],
    ...(withNormals ? [[Int16Array, 2 * n]] : []),
  ]
  const [depth, cost, rgb, normals = null] = sharedArrays(specs, { minBytes: 0 })
  return { depth, cost, rgb, normals }
}

// finishDepthMap as one job, for a helper (depthHelpers.js) or for the depth worker's own
// thread: `job` is { dm, of, opts } (finishDepthMap's arguments). → its result with the log
// events it made (`logs`) and the thread time it took (`ms`, `pause()`s left out).
export async function finishDepthMapJob({ dm, of, opts }, pause = async () => {}) {
  const logs = []
  let ms = 0,
    t = performance.now()
  const yieldNow = async () => {
    ms += performance.now() - t
    await pause()
    t = performance.now()
  }
  const out = await finishDepthMap(dm, of, { ...opts, emit: (ev, args) => logs.push([ev, args]), yieldNow })
  return { ...out, logs, ms: ms + performance.now() - t }
}

// `dm` the computed map (its depth plane is filtered in place or replaced), `img` its
// image, `rRef` / `refMask` its raster and mask (a raster kept without its photo has the
// colours of the first-pass map as `rRef.rgb`), `ref` its matching frame (K), `srcUuids`
// its source views, `imgBestK` and `imgMs` for the log. `yieldNow` pauses between the
// steps so the next map's GPU work keeps being submitted.
// `wasmPlanes`: the map's planes are made in shared memory (sharedPlanes).
// `store`: the map is only to be saved, so it leaves as `stored` (serializeDepthMap), with
// its preview, in place of its planes.
// → { map, planes (its transferable buffers), cs (costStats over its depth) }
export async function finishDepthMap(
  dm,
  { img, rRef, refMask, ref, srcUuids, imgBestK, imgMs },
  { speckleFilter, filterRadius, filterRelTol, emit, yieldNow, wasmPlanes = false, store = false },
) {
  const out = wasmPlanes ? sharedPlanes(dm.depth.length, !!dm.normals) : null
  // P2.1: invalidate "no measurement" pixels before filtering. A pixel no source
  // ever saw keeps its random init depth at the max cost 2.0; left in place, the
  // speckle filter's median mixes that junk into good neighbours. Zero its depth
  // so it reads as a hole (depth<=0) everywhere downstream.
  {
    let culled = 0
    for (let k = 0; k < dm.depth.length; k++) {
      if (dm.depth[k] > 0 && dm.cost[k] >= 1.99) {
        dm.depth[k] = 0
        culled++
      }
      // The value that says a pixel was filled and not matched (flatFill.js): one step past it
      // for a matched cost that is exactly it.
      if (dm.cost[k] === FILLED_COST) dm.cost[k] = FILLED_COST + 2 ** -24
    }
    if (culled)
      emit('log', [`Depth maps: ${img.name} — invalidated ${culled} no-measurement px (cost≈2.0)`, 'debug', 'Dense'])
  }
  await yieldNow()
  // Median / speckle filter: clean per-image noise before the cross-view fusion
  // gate sees it (the per-image PatchMatch has no geometric consistency check).
  if (speckleFilter) {
    const {
      depth: fdepth,
      removed,
      smoothed,
    } = await filterDepthMapChunked(
      dm.depth,
      dm.width,
      dm.height,
      { radius: filterRadius, relTol: filterRelTol },
      yieldNow,
      undefined,
      ...(out ? [out.depth] : []),
    )
    dm.depth = fdepth
    emit('log', [
      `Depth maps: ${img.name} — speckle filter dropped ${removed} px, smoothed ${smoothed}`,
      'debug',
      'Dense',
    ])
  }
  // Drop masked regions from the dense cloud: zero the depth there so fusion
  // (which treats depth <= 0 as "no data") skips those pixels.
  // The mask moves with the raster (undistortion, or the fisheye canvas, whose pixels
  // off the photo are dropped too).
  if (out && dm.depth !== out.depth) {
    out.depth.set(dm.depth)
    dm.depth = out.depth
  }
  if (out) {
    out.cost.set(dm.cost)
    dm.cost = out.cost
  }
  const maskLut = refMask
  if (maskLut && maskLut.length === dm.depth.length) {
    for (let k = 0; k < dm.depth.length; k++) if (maskLut[k]) dm.depth[k] = 0
  }
  let rgb = rRef.channel
    ? rgbFromChannel(rRef.channel, out?.rgb)
    : rRef.data
      ? rgbFromRgba(rRef.data, rRef.width, rRef.height, out?.rgb)
      : rRef.rgb
  if (out && rgb !== out.rgb) {
    out.rgb.set(rgb)
    rgb = out.rgb
  }
  await yieldNow()
  const displayBlob = await depthToPng(dm.depth, dm.width, dm.height)
  // F4: for film images the depth preview is in the canonical frame, not scan
  // space, so it won't line up with the scan in the viewer (v1 limitation).
  if (rRef.fid) {
    emit('log', [
      `Depth maps: ${img.name} — preview is in the canonical fiducial frame ` +
        `(${dm.width}×${dm.height}), not scan space`,
      'debug',
      'Dense',
    ])
  }
  if (rRef.pad) {
    emit('log', [
      `Depth maps: ${img.name} — fisheye resampled onto a ${dm.width}×${dm.height} pinhole canvas ` +
        `(up to ${FISHEYE_DENSE_MAX_DEG}° off-axis); its preview is in that frame, not the photo's`,
      'debug',
      'Dense',
    ])
  }
  // Per-pixel diagnostics: how many pixels got a depth, and the matching-cost
  // distribution over those pixels (low cost = confident; high = likely junk
  // that fusion's maxCost gate will drop — the key signal for dense quality).
  const cs = costStats(dm.depth, dm.cost)
  const valid = cs.valid
  const seedPct = ((100 * dm.seeded) / dm.depth.length).toFixed(1)
  emit('log', [
    `Depth maps: ${img.name} — ${srcUuids.length} sources (best-${imgBestK}), ${dm.width}×${dm.height}, ` +
      `depth ${dm.depthMin.toFixed(2)}–${dm.depthMax.toFixed(2)} (${dm.seeded} seeds, ${seedPct}%), ` +
      `${((100 * valid) / dm.depth.length).toFixed(0)}% with depth, ` +
      `cost median ${cs.median.toFixed(2)} / p95 ${cs.p95.toFixed(2)}, ${(imgMs / 1000).toFixed(1)}s`,
    'debug',
    'Dense',
  ])

  let normals = dm.normals ? (isOct(dm.normals) ? dm.normals : encodeOctNormals(dm.normals)) : null
  if (out?.normals && normals) {
    out.normals.set(normals)
    normals = out.normals
  }
  const map = {
    uuid: img.uuid,
    name: img.name,
    width: dm.width,
    height: dm.height,
    K: ref.K,
    R: img.R,
    t: img.t,
    // The views it was matched against: a map stays valid only while they are as they were
    // (core/dense/depthReuse.js).
    sources: [...srcUuids],
    // Where the search went nearer than the tie points: the near end of their range, for the
    // cross-view filter (core/dense/geomFilter.js keepConnected).
    ...(dm.tieNear > 0 && { tieNear: dm.tieNear }),
    // Per-pixel converged plane normals (camera-frame, unit, nz<0). Kept
    // alongside depth for fusion → Poisson meshing. Holes are defined by
    // depth<=0 everywhere downstream, so stale normals under a zeroed depth are
    // harmless and deliberately NOT cleaned up. Octahedral, 4 B/px (octNormals.js):
    // a whole map's kernel returns Float32, a tiled one is assembled octahedral.
    depth: dm.depth,
    cost: dm.cost,
    normals,
    rgb,
    displayBlob,
  }
  if (store) {
    const stored = serializeDepthMap(map)
    const { depth: _depth, cost: _cost, normals: _normals, rgb: _rgb, ...kept } = map
    return { map: { ...kept, stored }, planes: transferList(Object.values(stored.buffers)), cs }
  }
  // Shared planes are posted uncopied and never transferred (transferList leaves them out).
  const planes = transferList([dm.depth, dm.cost, rgb, normals])
  return { map, planes, cs }
}
