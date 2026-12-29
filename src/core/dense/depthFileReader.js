import { localArray } from '../bigArray.js'
import { DEPTH_PLANES, planeBytes } from './depthMapCodec.js'

// A stored plane is read and decoded (depthMapCodec.js DEPTH_PLANES) a chunk of whole rows at
// a time into the array the pipeline works on, so beside that array only one chunk is held.
// A large plane in one arrayBuffer() was refused by the browser when two workers each read
// one of about 2 GB (NotReadableError, or a failed buffer allocation).
// `local`: the planes stay in this worker (fusion, the depth filter's judging), so a large
// one goes into WebAssembly memory (core/bigArray.js localArray), outside the tab's 16 GiB of
// ArrayBuffers: a slab's reads of whole 29,900 px planes (6.6 GB a map, beside 3.5 GB of
// comparison planes) ran the pool dry while the last slab's waited for the collector.
// Such a buffer cannot be transferred: a plane that is posted is read without it.
const LIMITS = { chunkBytes: 64 * 2 ** 20, localMin: undefined }
let limits = LIMITS
// Tests only: smaller thresholds (null: the defaults), so small planes take the large path.
export function setReadLimits(next = null) {
  limits = next ? { ...LIMITS, ...next } : LIMITS
}

const corrupt = (entry, what) => new Error(`Corrupt depth map ${entry.uuid}${what}; recompute depth maps`)

// One plane of a map, or its `box` = [u0, u1, v0, v1] (inclusive; null: none of it, absent:
// all of it), row-major. A missing file, or one of another size than the dimensions say (a
// truncated write, a half-deleted project), must surface as "recompute the depth maps",
// never as planes that fuse into a silently wrong dense cloud.
// `headed`: the head is read with the first rows, not by itself.
async function readPlane(entry, key, { box, local = false, chunkBytes = limits.chunkBytes, headed = false } = {}) {
  const { width: W, height: H } = entry
  const plane = DEPTH_PLANES[key],
    file = entry.files?.[key]
  if (!(W > 0) || !(H > 0) || !file || file.size !== planeBytes(W, H)[key]) throw corrupt(entry, ` (${key})`)
  const [u0, u1, v0, v1] = box === undefined ? [0, W - 1, 0, H - 1] : (box ?? [0, -1, 0, -1])
  const w = Math.max(0, u1 - u0 + 1),
    h = Math.max(0, v1 - v0 + 1)
  const n = w * h * plane.per
  const out = local ? localArray(plane.T, n, { minBytes: limits.localMin }) : new plane.T(n)
  if (!n) return out
  const rowBytes = W * plane.bytes,
    rows = Math.max(1, Math.floor(chunkBytes / rowBytes))
  let decode = null
  for (let v = v0; v <= v1; v += rows) {
    const k = Math.min(rows, v1 - v + 1)
    const from = plane.head + v * rowBytes
    const start = headed && v === 0 ? 0 : from
    const read = new Uint8Array(await file.slice(start, from + k * rowBytes).arrayBuffer())
    decode ??= plane.decoder(
      !plane.head
        ? null
        : start === 0
          ? read.buffer.slice(0, plane.head)
          : await file.slice(0, plane.head).arrayBuffer(),
    )
    const chunk = read.subarray(from - start)
    if (w === W) decode(chunk, out, (v - v0) * W * plane.per)
    else
      for (let r = 0; r < k; r++) {
        const at = r * rowBytes + u0 * plane.bytes
        decode(chunk.subarray(at, at + w * plane.bytes), out, (v - v0 + r) * w * plane.per)
      }
    // Freed now, not at the next collection: fusion reads thousands of planes.
    read.buffer.transfer?.(0)
  }
  return out
}

const cameraOf = ({ uuid, name, width, height, K, R, t }) => ({ uuid, name, width, height, K, R, t })

// File/Blob handles are structured-cloned without materializing their bytes.
// Each call owns one map; callers release it before requesting its replacement.
// `local`: see above (also for the readers below).
export async function readDepthFiles(entry, { local = false } = {}) {
  // Normals are optional, but a present-and-wrong-sized file is still corruption.
  const normals = entry.files?.nrm?.size > 0
  const depth = await readPlane(entry, 'depth', { local })
  const cost = await readPlane(entry, 'cost', { local })
  const rgb = await readPlane(entry, 'rgb', { local })
  return {
    ...cameraOf(entry),
    depth,
    cost,
    rgb,
    normals: normals ? await readPlane(entry, 'nrm', { local }) : null,
  }
}

// A comparison view in streamed fusion's consistency check reads only its depth
// plane and camera. Every reference map is checked against every other map, so
// the comparison reads are N² — loading the cost/rgb/normal sidecars too (7 B/px
// instead of 2) made them several times the I/O and allocation for data nobody reads.
export async function readDepthOnly(entry, { local = false } = {}) {
  return { ...cameraOf(entry), depth: await readPlane(entry, 'depth', { local }) }
}

// A map for the orthophoto: its camera and only the planes asked for. Its passes test
// visibility against the depth, read the cost for the blends and the gate that use it, and
// the map's own colour only where a photo is missing or the survey samples it.
// A depth plane's head is read with its rows: the orthophoto reads thousands of planes, and
// in its workers a read of the head alone took longer than that of the rows. The depth run's
// reads stay as they were: how many of its planes wait to be moved follows from their pace.
export async function readDepthPlanes(entry, { depth = true, cost = false, rgb = false, local = false } = {}) {
  return {
    ...cameraOf(entry),
    depth: depth ? await readPlane(entry, 'depth', { headed: true, local }) : null,
    cost: cost ? await readPlane(entry, 'cost', { local }) : null,
    rgb: rgb ? await readPlane(entry, 'rgb', { local }) : null,
  }
}

// A reference map in the streamed cross-view filter needs its depth and cost — never
// its rgb or normals.
export async function readDepthAndCost(entry, { local = false } = {}) {
  return { depth: await readPlane(entry, 'depth', { local }), cost: await readPlane(entry, 'cost', { local }) }
}

// A map for fusion's pre-passes (core/dense/fusionPlan.js `{ light }` requests): its
// camera, depth and cost, never its rgb or normals (most of its bytes).
export async function readDepthCostMap(entry, { local = false } = {}) {
  return { ...cameraOf(entry), ...(await readDepthAndCost(entry, { local })) }
}

// A reference map's pixel box for one fusion slab (fusion.js, tiled streamed runs):
// `box` = [u0, u1, v0, v1] (inclusive, the slab outline's), null for none. The planes
// hold only the box, row-major, and `crop` = { u0, v0, w, h } says where they sit;
// width, height, K, R and t stay the whole map's, so every pixel keeps its own
// coordinates and a plane is read at (v − v0)·w + (u − u0). A very large map's slab
// then holds its share of the map, not all of it (a 185-MP map is 2.8 GB of planes).
export function cropMapPlanes(map, box) {
  const W = map.width
  const [u0, u1, v0, v1] = box ?? [0, -1, 0, -1]
  const w = Math.max(0, u1 - u0 + 1),
    h = Math.max(0, v1 - v0 + 1)
  const take = (plane, per) => {
    if (!plane) return null
    const out = new plane.constructor(w * h * per)
    for (let r = 0; r < h; r++)
      out.set(plane.subarray(((v0 + r) * W + u0) * per, ((v0 + r) * W + u0 + w) * per), r * w * per)
    return out
  }
  const nrmPer = map.normals ? map.normals.length / (W * map.height) : 0
  return {
    ...map,
    depth: take(map.depth, 1),
    cost: take(map.cost, 1),
    rgb: take(map.rgb, 3),
    normals: take(map.normals, nrmPer),
    crop: { u0, v0, w, h },
  }
}

// cropMapPlanes read from the map's files: each plane's rows v0…v1 in chunks of about
// `chunkBytes`, the box's columns kept, so at most one chunk beside the box is held.
export async function readDepthCrop(entry, box, { chunkBytes, local = false } = {}) {
  const [u0, u1, v0, v1] = box ?? [0, -1, 0, -1]
  const read = (key) => readPlane(entry, key, { box, local, chunkBytes })
  const normals = entry.files?.nrm?.size > 0
  return {
    ...cameraOf(entry),
    depth: await read('depth'),
    cost: await read('cost'),
    rgb: await read('rgb'),
    normals: normals ? await read('nrm') : null,
    crop: { u0, v0, w: Math.max(0, u1 - u0 + 1), h: Math.max(0, v1 - v0 + 1) },
  }
}
