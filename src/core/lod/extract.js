// Points out of an octree into memory (dev/planning/plan-lod.md ▸ L5): what a tool
// that needs resident points reads from a streamed cloud. Pure over a reader
// (core/lod/reader.js).
//
// The octree's levels are even subsamples (every level halves the spacing), so a
// budget is met by stopping at a level: every node inside the box down to that level,
// which is the whole cloud thinned evenly, never a cut-off part of it. A tool that
// needs no more than a given spacing (a DEM of a given cell size) stops there too.

import { MAX_FLOAT64_XYZ_POINTS, POS_CHUNK_POINTS } from '../bufferLimit.js'
import { nodeCube } from './octree.js'
import { arrayOfType } from './nodeCodec.js'
import { decodeOctInto } from '../dense/octNormals.js'
import { sharedArray, sharedArrays } from '../bigArray.js'
import { regionClassCounts } from '../products/exportFilter.js'
import { regionContains } from '../products/region.js'

const intersects = (cube, box) =>
  [0, 1, 2].every(
    (k) => cube.min[k] <= (box.max[k] ?? Infinity) && cube.min[k] + cube.size >= (box.min[k] ?? -Infinity),
  )

/**
 * Which nodes to read. box { min: [x,y,z], max } (null sides unbounded) in the
 * cloud's coordinates; maxPoints: the budget (the root level is always read);
 * minSpacing: no level finer than this is needed; chunked: the caller takes the
 * positions in chunks (extractPoints), so one buffer's wall does not cap the read.
 * → { nodes, level, deepest, estimate (points in the chosen nodes, before the box and
 * class filters), spacing, complete (every level read) }
 */
export function planExtract(nodes, lod, { box = null, maxPoints = Infinity, minSpacing = 0, chunked = false } = {}) {
  // An unchunked read lands in one Float64 xyz buffer: never plan past the browser's
  // buffer wall (core/bufferLimit.js), whatever budget the caller derived maxPoints from.
  if (!chunked) maxPoints = Math.min(maxPoints, MAX_FLOAT64_XYZ_POINTS)
  const hits = [],
    perLevel = []
  for (const n of nodes.values()) {
    if (box && !intersects(nodeCube(lod.root, n.key), box)) continue
    hits.push(n)
    perLevel[n.key[0]] = (perLevel[n.key[0]] ?? 0) + n.count
  }
  const deepest = perLevel.length - 1
  let level = 0,
    estimate = perLevel[0] ?? 0
  for (let l = 1; l <= deepest; l++) {
    if (lod.spacing / 2 ** (l - 1) <= minSpacing) break // the level above is fine enough
    const next = estimate + (perLevel[l] ?? 0)
    if (next > maxPoints) break
    estimate = next
    level = l
  }
  return {
    nodes: hits.filter((n) => n.key[0] <= level),
    level,
    deepest,
    estimate,
    spacing: lod.spacing / 2 ** level,
    complete: level >= deepest,
  }
}

/**
 * Read the planned nodes into one flat cloud { count, pos: Float64Array, col?, nrm?,
 * attributes }. `box` filters points (the nodes only bound it; a region with a polygon
 * keeps the points inside the polygon); `classes` (a Set of
 * LAS classes) keeps those; `fields: 'xyz'` reads positions only. `chunked`: `pos` is
 * an array of `chunkPoints`-point chunks (core/bufferLimit.js posChunks), written as
 * the nodes are read, so a read past one buffer's wall holds no second copy. `shared`
 * (with `chunked`): the chunks in shared memory (core/bigArray.js), for a caller that
 * hands them to several workers.
 */
export async function extractPoints(
  reader,
  plan,
  lod,
  {
    box = null,
    classes = null,
    fields = 'all',
    chunked = false,
    shared = false,
    chunkPoints = POS_CHUNK_POINTS,
    onProgress,
  } = {},
) {
  const newChunk = (n) => (shared ? sharedArray(Float64Array, n, { minBytes: 0 }) : new Float64Array(n))
  const lo = [0, 1, 2].map((k) => box?.min?.[k] ?? -Infinity),
    hi = [0, 1, 2].map((k) => box?.max?.[k] ?? Infinity)
  const wantCol = fields !== 'xyz' && lod.layout.colour
  const wantNormals = fields !== 'xyz' && !!lod.layout.normals
  const attrs = fields === 'xyz' ? [] : lod.layout.attributes
  const parts = []
  const chunks = [] // chunked: the positions, filled in node order
  let cur = null, // the chunk being filled, and its next free point
    curN = 0
  const putChunked = (src, keep, n) => {
    for (let k = 0; k < n; k++) {
      if (!cur || curN === chunkPoints) {
        if (cur) chunks.push(cur)
        cur = newChunk(3 * chunkPoints)
        curN = 0
      }
      const i = keep[k]
      cur[3 * curN] = src[3 * i]
      cur[3 * curN + 1] = src[3 * i + 1]
      cur[3 * curN + 2] = src[3 * i + 2]
      curN++
    }
  }
  let total = 0,
    read = 0
  for (const node of plan.nodes) {
    const pts = await reader.read(node, { as: 'absolute' })
    read += node.count
    const cls = classes ? pts.attributes.classification : null
    const keep = new Uint32Array(pts.count)
    let n = 0
    for (let i = 0; i < pts.count; i++) {
      const x = pts.pos[3 * i],
        y = pts.pos[3 * i + 1],
        z = pts.pos[3 * i + 2]
      if (x < lo[0] || x > hi[0] || y < lo[1] || y > hi[1] || z < lo[2] || z > hi[2]) continue
      // A polygon region given as the box: its bounds read the nodes, its outline filters.
      if (box?.polygon && !regionContains(box, x, y, z)) continue
      if (cls && !classes.has(cls[i])) continue
      keep[n++] = i
    }
    // Only the kept points are held past this node: a box read near the point budget
    // otherwise held every node's full decode (positions and all attributes) until the
    // end, about twice the data.
    if (n) {
      if (chunked) putChunked(pts.pos, keep, n)
      if (!chunked || wantCol || wantNormals || attrs.length)
        parts.push(compactNode(pts, keep.subarray(0, n), { wantCol, wantNormals, attrs, xyz: !chunked }))
      total += n
    }
    onProgress?.(read, plan.estimate)
  }
  // The last chunk cut to its points (a copy of at most one chunk).
  if (cur) {
    if (curN === chunkPoints) chunks.push(cur)
    else {
      const last = newChunk(3 * curN)
      last.set(cur.subarray(0, 3 * curN))
      chunks.push(last)
    }
  }
  const pos = chunked ? chunks : new Float64Array(3 * total)
  const col = wantCol ? new Uint8Array(3 * total) : null
  const nrm = wantNormals ? new Float32Array(3 * total) : null
  const T = {
    uint8: Uint8Array,
    int8: Int8Array,
    uint16: Uint16Array,
    int16: Int16Array,
    uint32: Uint32Array,
    int32: Int32Array,
    float32: Float32Array,
    float64: Float64Array,
  }
  const attributes = Object.fromEntries(attrs.map((a) => [a.name, new T[a.type](total)]))
  let o = 0
  for (const part of parts) {
    if (!chunked) pos.set(part.pos, 3 * o)
    if (col) col.set(part.col, 3 * o)
    if (nrm) decodeOctInto(part.oct, nrm, o)
    for (const a of attrs) attributes[a.name].set(part.attributes[a.name], o)
    o += part.count
  }
  return { count: total, pos, ...(col ? { col } : {}), ...(nrm ? { nrm } : {}), attributes }
}

// A node's kept points as arrays of their own, so the full decode can be collected.
// `xyz: false` leaves the positions out (a chunked read has written them already).
function compactNode(pts, keep, { wantCol, wantNormals, attrs, xyz = true }) {
  const n = keep.length
  const pos = new Float64Array(xyz ? 3 * n : 0)
  const col = wantCol ? new Uint8Array(3 * n) : null
  const oct = wantNormals ? new Int16Array(2 * n) : null
  const attributes = Object.fromEntries(attrs.map((a) => [a.name, new pts.attributes[a.name].constructor(n)]))
  for (let k = 0; k < n; k++) {
    const i = keep[k]
    if (xyz) {
      pos[3 * k] = pts.pos[3 * i]
      pos[3 * k + 1] = pts.pos[3 * i + 1]
      pos[3 * k + 2] = pts.pos[3 * i + 2]
    }
    if (col) {
      col[3 * k] = pts.col[3 * i]
      col[3 * k + 1] = pts.col[3 * i + 1]
      col[3 * k + 2] = pts.col[3 * i + 2]
    }
    if (oct) {
      oct[2 * k] = pts.oct[2 * i]
      oct[2 * k + 1] = pts.oct[2 * i + 1]
    }
    for (const a of attrs) attributes[a.name][k] = pts.attributes[a.name][i]
  }
  return { count: n, pos, col, oct, attributes }
}

/**
 * regionClassCounts (core/products/exportFilter.js) of every point of an octree, a node at
 * a time: only the nodes the box meets are read, and the cloud is not held.
 */
export async function countInRegion(reader, lod, region) {
  let inside = 0
  const byClass = new Map()
  for (const node of reader.nodes.values()) {
    if (!intersects(nodeCube(lod.root, node.key), region)) continue
    const part = regionClassCounts(await reader.read(node, { as: 'absolute' }), region)
    inside += part.inside
    for (const [value, n] of part.byClass) byClass.set(value, (byClass.get(value) ?? 0) + n)
  }
  return { inside, byClass }
}

// ── A whole read by several workers ──
// Every point of an octree in the order extractPoints reads them, that of the hierarchy's
// nodes, each node's place known from the counts before it: several workers fill their
// parts of the same arrays. Each takes a stretch of the data file, which holds the nodes in
// another order, so it reads large pieces of it and not node by node.

/**
 * The nodes cut into at most `parts` runs of about equal points, by their place in the data
 * file. → [{ nodes: [node with `at` (its first point in the whole read) and `own` (in the
 * run)], count }]
 */
export function planRuns(nodes, parts) {
  let total = 0
  const placed = nodes.map((node) => {
    const at = total
    total += node.count
    return { ...node, at }
  })
  placed.sort((a, b) => a.offset - b.offset)
  const runs = []
  let own = [],
    before = 0,
    count = 0
  placed.forEach((node, i) => {
    own.push({ ...node, own: count })
    count += node.count
    if (before + count < (total * (runs.length + 1)) / parts && i < placed.length - 1) return
    if (count) runs.push({ nodes: own, count })
    before += count
    own = []
    count = 0
  })
  return runs
}

/**
 * `layout` with only what a read of the whole cloud is to give: `colour`, `normals` and
 * the `attributes` of those names; all of them where one is not said.
 */
export const partLayout = (layout, { colour = true, normals = true, attributes } = {}) => ({
  ...layout,
  colour: colour && layout.colour,
  normals: normals && !!layout.normals,
  attributes: (layout.attributes ?? []).filter((a) => !attributes || attributes.includes(a.name)),
})

/** The bytes a point of an octree of `layout` takes in such arrays. */
export const pointBytes = (layout, Pos) =>
  3 * Pos.BYTES_PER_ELEMENT +
  (layout.colour ? 3 : 0) +
  (layout.normals ? 12 : 0) +
  (layout.attributes ?? []).reduce((n, a) => n + arrayOfType(a.type).BYTES_PER_ELEMENT, 0)

/**
 * Empty arrays for `count` points of an octree of `layout`, positions of type `Pos`, in
 * shared memory where the page has it. → { count, pos, col: Uint8Array | null,
 * nrm: Float32Array | null, attributes }
 */
export function pointArrays(layout, count, Pos) {
  const attrs = layout.attributes ?? []
  const [pos, col, nrm, ...values] = sharedArrays(
    [
      [Pos, 3 * count],
      [Uint8Array, layout.colour ? 3 * count : 0],
      [Float32Array, layout.normals ? 3 * count : 0],
      ...attrs.map((a) => [arrayOfType(a.type), count]),
    ],
    { minBytes: 0 },
  )
  return {
    count,
    pos,
    col: layout.colour ? col : null,
    nrm: layout.normals ? nrm : null,
    attributes: Object.fromEntries(attrs.map((a, k) => [a.name, values[k]])),
  }
}

/** The arrays of points [at, at + count) of `points`, as views of the same memory. */
export function pointRange({ pos, col, nrm, attributes }, { at, count }) {
  return {
    count,
    pos: pos.subarray(3 * at, 3 * (at + count)),
    col: col?.subarray(3 * at, 3 * (at + count)) ?? null,
    nrm: nrm?.subarray(3 * at, 3 * (at + count)) ?? null,
    attributes: Object.fromEntries(Object.entries(attributes).map(([k, a]) => [k, a.subarray(at, at + count)])),
  }
}

/** `part` (a run read on its own, or a node) into `points` from point `at` on. */
export function putPoints(points, part, at) {
  points.pos.set(part.pos, 3 * at)
  points.col?.set(part.col, 3 * at)
  if (points.nrm) {
    if (part.nrm) points.nrm.set(part.nrm, 3 * at)
    else decodeOctInto(part.oct, points.nrm, at)
  }
  for (const [name, values] of Object.entries(points.attributes)) values.set(part.attributes[name], at)
}

/**
 * Reads a run's nodes (planRuns) from `reader` (core/lod/cloudSource.js) into `into`: each
 * at its place in the whole read, or, where `into` holds the run alone (`own`), in the run.
 * `pieceBytes`: the most of the data file in one read (reader.js readEach).
 */
export async function readRun(reader, run, into, { own = false, pieceBytes } = {}) {
  const take = (node, part) => putPoints(into, part, own ? node.own : node.at)
  if (reader.readEach) return reader.readEach(run.nodes, { as: 'absolute', pieceBytes }, take)
  for (const node of run.nodes) take(node, await reader.read(node, { as: 'absolute' }))
}
