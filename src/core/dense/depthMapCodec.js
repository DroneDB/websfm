// Pure (de)serialization of dense Stage A depth maps ↔ flat binary sidecars.
//
// A depth map is the most expensive artifact the pipeline produces (minutes per
// image on CPU), so unlike the other recomputable caches it is persisted. The
// heavy part is four per-pixel planes; everything else (dims, K, R, t) is a few
// bytes of metadata. This module is the pure half — it knows the on-disk layout
// but nothing about OPFS or the store; `utils/opfs.js` does the I/O and
// `useReconstructionStore` decides when.
//
// A plane is stored compactly and read back into the array the pipeline works on, so
// only this module knows the stored form. Layout, per map:
//   meta    → an entry in depthmaps/index.json
//   depth   Float32 near, far, then Uint16 W·H: linear in the logarithm of the depth
//           between them (code 1 = far, 65535 = near), 0 = no value. A step is the same
//           share of every depth, and a wrong pixel close to the camera widens it little.
//           Read as Float32 metres along the camera ray; 0 means "no data". The range
//           travels with its codes, so a plane staged beside another one decodes by itself.
//   cost    Uint8 W·H: the ZNCC matching cost in steps of 0.01, read as the middle of its
//           step, so a gate at a multiple of 0.01 (fusion, filter, ortho) decides as on
//           the cost itself. From 2.55 it saturates, past every gate. Read as Float32.
//   nrm     3 B·W·H: camera-frame unit plane normals, octahedral in 12 bits a component.
//           Read as the Int16 octahedral plane of octNormals.js. Absent on runs that
//           produced none — do NOT heal.
//   rgb     Uint8 3·W·H working-resolution colour (ortho reads it)

import { isSharedArray, localArray, viewAs } from '../bigArray.js'
import { encodeOctNormals, isOct } from './octNormals.js'

export const DEPTH_BIN_KEYS = ['depth', 'cost', 'nrm', 'rgb']

const RANGE_BYTES = 8
const TOP_CODE = 65535
// The least a range spans, as far/near − 1: below it a step would be finer than
// a Float32 depth tells apart, so two codes would read as one depth.
const MIN_SPAN = 1 / 64
const COST_PER_UNIT = 100
/** The cost a pixel filled from the plane around it reads as (flatFill.js): it was not
 *  matched. Under every cost gate at its default, and above most matched costs, so that a
 *  measured pixel is preferred where costs decide. Stored as a code no matched pixel has
 *  (a matched cost is at most 2). */
export const FILLED_COST = 0.75
const FILLED_CODE = 254
const NORMAL_HALF = 2047 // 12 bits: 0 … 4094, the middle is 0
const OCT16 = 32767

// The bytes of one stored plane: a large one in WebAssembly memory (core/bigArray.js),
// outside the tab's buffer pool, as the planes of a very large map are.
const bytesFor = (n) => localArray(Uint8Array, n)

// The range a plane whose depths span min…max is stored with: [near, far], [0, 0] without
// any depth.
function rangeOf(min, max) {
  if (!(max > 0)) return [0, 0]
  const near = Math.fround(min)
  const far = Math.max(Math.fround(max), Math.fround(near * (1 + MIN_SPAN)))
  if (!(near > 0 && far < Infinity)) throw new RangeError('a depth map holds a depth past the range of a number')
  return [near, far]
}

function spanOf(depth) {
  let min = Infinity,
    max = 0
  for (let i = 0; i < depth.length; i++) {
    const d = depth[i]
    if (d > 0) {
      if (d < min) min = d
      if (d > max) max = d
    }
  }
  return rangeOf(min, max)
}

// Depths whose Float32 bits agree above this shift share one straight piece of the logarithm.
const PIECE_SHIFT = 12
const floatValue = new Float32Array(1)
const floatBits = new Uint32Array(floatValue.buffer)

// The first depth of a piece, and the piece a depth is in.
function pieceStart(piece) {
  floatBits[0] = piece << PIECE_SHIFT
  return floatValue[0]
}
function pieceOf(d) {
  floatValue[0] = d
  return floatBits[0] >>> PIECE_SHIFT
}

// What writeCodes needs of a plane's range. The bits of a Float32 are close to its
// logarithm, so their upper part finds the piece, 1/2048 of the depth wide at most: the
// straight line over it is within 0.13 steps in the narrowest range and far less in others,
// and takes half the time of Math.log.
function depthCoder([near, far]) {
  const first = pieceOf(near),
    pieces = pieceOf(far) - first + 1
  const scale = (TOP_CODE - 1) / Math.log(far / near)
  const slope = new Float64Array(pieces),
    offset = new Float64Array(pieces)
  for (let k = 0; k < pieces; k++) {
    const from = pieceStart(first + k),
      to = pieceStart(first + k + 1)
    slope[k] = (-Math.log(to / from) * scale) / (to - from)
    offset[k] = Math.log(far / from) * scale - slope[k] * from + 1.5
  }
  return { near, far, first, slope, offset }
}

// Writes the codes of `depths` into a plane's codes, the k-th at `pixels[k]` (null: at k).
// Where there is no depth the code stays. A depth outside the plane's range is an error of
// the caller: it is never clipped.
function writeCodes(codes, { near, far, first, slope, offset }, depths, pixels = null) {
  for (let k = 0; k < depths.length; k++) {
    const d = depths[k]
    if (!(d > 0)) continue
    if (!(d >= near && d <= far)) throw new RangeError(`depth ${d} is outside its map's range ${near}–${far}`)
    const piece = pieceOf(d) - first
    codes[pixels ? pixels[k] : k] = slope[piece] * d + offset[piece] // truncated: 1 + the nearest step
  }
}

/** The stored depth plane. `range` is the plane's own when the caller has already measured
 *  it. */
export function encodeDepth(depth, range = spanOf(depth)) {
  const n = depth.length
  const out = bytesFor(RANGE_BYTES + 2 * n)
  const head = new Float32Array(out.buffer, out.byteOffset, 2)
  head.set(range)
  writeCodes(new Uint16Array(out.buffer, out.byteOffset + RANGE_BYTES, n), depthCoder(head), depth)
  return out
}

/** The codes of a stored depth plane (its whole ArrayBuffer), as a view: 0 is no value. */
export const depthCodes = (stored) => new Uint16Array(stored, RANGE_BYTES)

/** [near, far] from the first bytes (an ArrayBuffer) of a stored depth plane. */
export function storedRange(head) {
  return Array.from(new Float32Array(head.slice(0, RANGE_BYTES)))
}

// code → depth, held inside the range: rounding to Float32 must not take an end past it.
function depthTable([near, far]) {
  const table = new Float32Array(TOP_CODE + 1)
  if (!(far > 0)) return table
  // A step is a constant ratio. The product is of doubles: its error stays far below a Float32's.
  const ratio = Math.exp(-Math.log(far / near) / (TOP_CODE - 1))
  let d = far
  for (let c = 2; c < TOP_CODE; c++) {
    d *= ratio
    table[c] = Math.min(far, Math.max(near, d))
  }
  table[1] = far
  table[TOP_CODE] = near
  return table
}

/** A map's measured depths: `depth` without the pixels filled from a plane (cost
 *  FILLED_COST), and how many those were. The same array where there are none. */
export function measuredDepth(depth, cost) {
  let filled = 0
  for (let i = 0; i < depth.length; i++) if (depth[i] > 0 && cost[i] === FILLED_COST) filled++
  if (!filled) return { depth, filled }
  const out = depth.slice()
  for (let i = 0; i < depth.length; i++) if (cost[i] === FILLED_COST) out[i] = 0
  return { depth: out, filled }
}

/** Takes the fills of flat regions out of a map's stored depth plane: a pixel marked filled
 *  has no depth again. Its cost keeps the mark, which says nothing where there is no depth, so
 *  that the two planes agree at every moment between the writes of the one and the other. */
export function removeFilledPlanes({ depth, cost }) {
  const codes = depthCodes(depth)
  const costs = new Uint8Array(cost)
  for (let i = 0; i < costs.length; i++) if (costs[i] === FILLED_CODE) codes[i] = 0
}

/** Writes the fills of a map's flat regions (flatFill.js) into its stored planes, `nrm` null
 *  where the map has none. The depth plane keeps its range, which the fills are within. */
export function writeFilledPlanes({ depth, cost, nrm }, fills) {
  const codes = depthCodes(depth)
  const coder = depthCoder(storedRange(depth))
  const costs = new Uint8Array(cost)
  const normals = nrm ? new Uint8Array(nrm) : null
  for (const { pixels, depths, normal } of fills) {
    const stored = normals ? encodeNormals(Float32Array.from(normal)) : null
    writeCodes(codes, coder, depths, pixels)
    for (let k = 0; k < pixels.length; k++) {
      const i = pixels[k]
      costs[i] = FILLED_CODE
      if (stored) normals.set(stored, 3 * i)
    }
  }
}

export function encodeCost(cost) {
  const n = cost.length
  const out = bytesFor(n)
  for (let i = 0; i < n; i++) {
    const c = cost[i] * COST_PER_UNIT
    // The store truncates; NaN (no measurement) saturates too.
    out[i] = cost[i] === FILLED_COST ? FILLED_CODE : c < FILLED_CODE ? c : 255
  }
  return out
}

/** The stored normals of a plane of either form (octNormals.js). */
export function encodeNormals(normals) {
  const oct = isOct(normals) ? normals : encodeOctNormals(normals)
  const n = oct.length >> 1
  const out = bytesFor(3 * n)
  const scale = NORMAL_HALF / OCT16
  for (let i = 0; i < n; i++) {
    // Truncated after adding a half: the nearest of the 4095 values, faster than Math.round.
    const x = (oct[2 * i] * scale + NORMAL_HALF + 0.5) | 0,
      y = (oct[2 * i + 1] * scale + NORMAL_HALF + 0.5) | 0
    out[3 * i] = x & 255
    out[3 * i + 1] = (x >> 8) | ((y & 15) << 4)
    out[3 * i + 2] = y >> 4
  }
  return out
}

let costTable = null
const costValues = () =>
  (costTable ??= Float32Array.from({ length: 256 }, (_, c) =>
    c === FILLED_CODE ? FILLED_COST : (c + 0.5) / COST_PER_UNIT,
  ))

let normalTable = null
const normalValues = () =>
  (normalTable ??= Int16Array.from({ length: 4096 }, (_, c) =>
    Math.round(((Math.min(c, 2 * NORMAL_HALF) - NORMAL_HALF) * OCT16) / NORMAL_HALF),
  ))

// How each stored plane is read: the array it gives and its values a pixel; its bytes a
// pixel, after `head` bytes; and `decoder(head)` → (src, out, at), which takes the stored
// bytes of whole pixels and writes their values into `out` from index `at`.
export const DEPTH_PLANES = {
  depth: {
    T: Float32Array,
    per: 1,
    bytes: 2,
    head: RANGE_BYTES,
    decoder: (head) => {
      const table = depthTable(storedRange(head))
      return (src, out, at) => {
        const codes = new Uint16Array(src.buffer, src.byteOffset, src.byteLength >> 1)
        for (let i = 0; i < codes.length; i++) out[at + i] = table[codes[i]]
      }
    },
  },
  cost: {
    T: Float32Array,
    per: 1,
    bytes: 1,
    head: 0,
    decoder: () => {
      const table = costValues()
      return (src, out, at) => {
        for (let i = 0; i < src.length; i++) out[at + i] = table[src[i]]
      }
    },
  },
  nrm: {
    T: Int16Array,
    per: 2,
    bytes: 3,
    head: 0,
    decoder: () => {
      const table = normalValues()
      return (src, out, at) => {
        for (let i = 0, o = at; i < src.length; i += 3, o += 2) {
          out[o] = table[src[i] | ((src[i + 1] & 15) << 8)]
          out[o + 1] = table[(src[i + 1] >> 4) | (src[i + 2] << 4)]
        }
      }
    },
  },
  rgb: { T: Uint8Array, per: 3, bytes: 3, head: 0, decoder: () => (src, out, at) => out.set(src, at) },
}

// Stored byte length of each plane at these dimensions.
export function planeBytes(width, height) {
  const px = width * height
  return Object.fromEntries(DEPTH_BIN_KEYS.map((k) => [k, DEPTH_PLANES[k].head + px * DEPTH_PLANES[k].bytes]))
}

// Hand back a typed array's bytes as a standalone ArrayBuffer. Planes arriving
// from the worker own their buffers, but a view onto a larger buffer would
// otherwise silently persist its neighbours' bytes too.
// A plane to write: its ArrayBuffer, or a copy of its part of one; a plane in shared
// memory (a run with wasm planes, core/bigArray.js) as the view itself, which the file
// writer takes in chunks (its buffer is the whole shared group, and a slice would copy it).
function bufferOf(ta) {
  if (isSharedArray(ta)) return ta
  return ta.byteOffset === 0 && ta.byteLength === ta.buffer.byteLength
    ? ta.buffer
    : ta.buffer.slice(ta.byteOffset, ta.byteOffset + ta.byteLength)
}

// An encoded plane owns its bytes: its ArrayBuffer, or the view of its wasm memory (whose
// buffer is whole 64 KiB pages).
const ownedBytes = (bytes) => (bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes)

// Coverage summary of a depth plane, computed once at write time (when the plane is
// already in hand) so the Quality Report ▸ Coverage view can read it from the tiny
// index without hydrating hundreds of MB of planes. validPx = count of depth > 0;
// depthMin/Max span the valid depths (null when none); depthMedian is the median
// valid depth (v3, PLAN-eval-quality-hub WS2.4 — the real representative depth for a
// true GSD, replacing the midpoint approximation). Collecting the valid depths to
// sort is a one-time cost at write, dwarfed by the minutes already spent computing
// the map.
// The median is selected, not sorted: a copy of every valid depth to sort was 8 B a
// pixel, past one browser buffer for a map over ~270 Mpx (and on the page's main
// thread, where saved maps are written). A positive float orders as its bits do, so
// two histograms of 2^16 bins (the high half of the bits, then the low half within the
// median's bin) give the exact (n >> 1)-th smallest depth in three passes.
export function depthCoverage(depth) {
  if (!depth || !depth.length) return { validPx: 0, depthMin: null, depthMax: null, depthMedian: null }
  let min = Infinity,
    max = -Infinity,
    n = 0
  const bits = depth instanceof Float32Array ? new Uint32Array(depth.buffer, depth.byteOffset, depth.length) : null
  const hi = new Uint32Array(65536)
  for (let i = 0; i < depth.length; i++) {
    const d = depth[i]
    if (d > 0) {
      n++
      if (d < min) min = d
      if (d > max) max = d
      if (bits) hi[bits[i] >>> 16]++
    }
  }
  if (!n) return { validPx: 0, depthMin: null, depthMax: null, depthMedian: null }
  return {
    validPx: n,
    depthMin: min,
    depthMax: max,
    depthMedian: bits ? medianOfBits(depth, bits, hi, n) : sortedMedian(depth, n),
  }
}

function medianOfBits(depth, bits, hi, n) {
  let k = n >> 1,
    top = 0
  while (k >= hi[top]) k -= hi[top++]
  const lo = new Uint32Array(65536)
  for (let i = 0; i < depth.length; i++) if (depth[i] > 0 && bits[i] >>> 16 === top) lo[bits[i] & 0xffff]++
  let low = 0
  while (k >= lo[low]) k -= lo[low++]
  return new Float32Array(new Uint32Array([((top << 16) | low) >>> 0]).buffer)[0]
}

// Any other array (a Float64 plane in a test): its valid depths sorted.
function sortedMedian(depth, n) {
  const vals = new Float64Array(n)
  let j = 0
  for (let i = 0; i < depth.length; i++) if (depth[i] > 0) vals[j++] = depth[i]
  return vals.sort()[n >> 1]
}

// A map's entry in the index: everything but its planes.
function depthMapMeta(m) {
  const cov = depthCoverage(m.depth)
  return {
    uuid: m.uuid,
    width: m.width,
    height: m.height,
    K: { fx: m.K.fx, fy: m.K.fy, cx: m.K.cx, cy: m.K.cy },
    R: m.R.map((row) => [...row]),
    t: [...m.t],
    ...(m.sources ? { sources: [...m.sources] } : {}),
    ...(m.tieNear > 0 && { tieNear: m.tieNear }),
    hasNormals: !!m.normals,
    validPx: cov.validPx,
    depthMin: cov.depthMin,
    depthMax: cov.depthMax,
    depthMedian: cov.depthMedian,
  }
}

// Split one in-memory depth map into { meta, buffers } for the writer. The
// display PNG (`displayBlob`) is deliberately dropped: the images store
// already persists it per image, and it is display-only. Normals are optional (a run that
// produced none); the other three planes are not. A map that comes `stored` was serialized
// where it was finished, off the page's thread (workers/ops/depthMapFinish.js).
export function serializeDepthMap(m) {
  if (m.stored) return m.stored
  const px = m.width * m.height
  if (m.rgb?.length !== 3 * px) throw new Error(`the depth map of ${m.name ?? m.uuid} has no colour plane`)
  const meta = depthMapMeta(m)
  return {
    meta,
    buffers: {
      depth: ownedBytes(encodeDepth(m.depth, rangeOf(meta.depthMin, meta.depthMax))),
      cost: ownedBytes(encodeCost(m.cost)),
      nrm: m.normals ? ownedBytes(encodeNormals(m.normals)) : null,
      rgb: bufferOf(m.rgb),
    },
  }
}

/** A whole stored plane in hand (an ArrayBuffer or view) as the array the pipeline reads. */
export function decodePlane(key, stored) {
  const plane = DEPTH_PLANES[key]
  const bytes = viewAs(Uint8Array, stored)
  const out = new plane.T(((bytes.length - plane.head) / plane.bytes) * plane.per)
  const head = plane.head ? bytes.slice(0, plane.head).buffer : null
  plane.decoder(head)(bytes.subarray(plane.head), out, 0)
  return out
}

// Depth maps live in the main sparse cloud's coordinate frame, so a re-run of the
// sparse reconstruction invalidates them. The cloud id is NOT enough on its own:
// `upsertSparseCloud` carries the previous id forward on a rebuild. Its
// `createdAt` is refreshed by every upsert, so id+createdAt is the fingerprint.
export function buildDepthIndex(maps, { sparseCloud, settings, region = null } = {}) {
  return {
    version: 3,
    sparseCloudId: sparseCloud?.id ?? null,
    sparseCreatedAt: sparseCloud?.createdAt ?? null,
    settings: settings ?? null,
    // The Region the maps were made for (core/products/region.js), whose photos alone have one.
    ...(region ? { region } : {}),
    maps: maps.map(depthMapMeta),
  }
}

// True when persisted maps cannot be trusted against the current sparse cloud.
// A missing stamp (hand-edited index) counts as stale: refusing
// costs a recompute, accepting risks a wrong cloud.
export function isDepthIndexStale(index, sparseCloud) {
  if (!index || !Array.isArray(index.maps) || !index.maps.length) return false
  if (!sparseCloud) return true
  if (index.sparseCloudId == null || index.sparseCreatedAt == null) return true
  return index.sparseCloudId !== sparseCloud.id || index.sparseCreatedAt !== sparseCloud.createdAt
}

// Total stored bytes of the per-pixel planes across maps — for the "persisted N MB" log
// line, computed from metadata alone so a restore can report before loading.
export function depthMapBytes(metas) {
  let total = 0
  for (const m of metas) {
    const want = planeBytes(m.width, m.height)
    total += want.depth + want.cost + want.rgb + (m.hasNormals ? want.nrm : 0)
  }
  return total
}
