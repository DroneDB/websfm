// Out-of-core octree build (plan-lod ▸ L2), PotreeConverter 2's scheme. Pure: the
// point source and the file storage are injected, so the same code runs in the
// worker (OPFS) and in tests (memory).
//
// 1. Distribute: one pass over the source puts every point, quantised, into the chunk
//    file of its cube at a fixed level (blocks of node-codec columns). A pool can share the
//    pass, each worker a range of the source into files of its own (distributeRange): read
//    in the order of the ranges, they hold the points of one worker's pass.
// 2. Re-split: a chunk file holding more than `chunkMax` points is streamed into its
//    eight children's files, until every chunk fits in memory.
// 3. Per chunk: read it, build its subtree in memory, write every node below the
//    chunk root to the data file; keep the root's points (a grid subsample: small).
// 4. Lift the levels above the chunks from the kept roots, write them.
// Memory stays bounded by one chunk plus the roots, not by the cloud.
//
// source  { count, bounds: { min, max }, colour: bool, normals?: bool,
//           attributes: [{ name, type }],
//           batches(): async iterator of { count, pos (Float32|Float64 3n, the
//           cloud's frame), col?: Uint8Array 3n, nrm?: Float32Array 3n or oct?:
//           Int16Array 2n (with `normals`), attributes?: { name: TypedArray } } }
// tmp     { append(name, u8), size(name), read(name, offset, length) → u8, remove(name) }
// out     { write(u8) → byte offset }  (sequential: the data file)
// opts.checkpoint  awaited between the parts of the work: a caller that has to stop the
//           build throws there, and the storage is closed on the way out

import { msg } from '../i18n/msg.js'
import { rootCube, buildSubtree, liftLevels, keyString, GRID } from './octree.js'
import { encodeNode, decodeNode } from './nodeCodec.js'
import { encodeOctNormals } from '../dense/octNormals.js'
import { encodeHierarchy } from './hierarchy.js'

// The most points of one chunk built in memory. The levels above the chunks are lifted from
// the chunks' roots, and a chunk of few points stays one node, so another size puts points
// in other nodes: it is one number, whatever builds the octree, never the memory budget's
// or the pool's. A chunk on each of eight workers, at about CHUNK_BYTES_PER_POINT a point (its
// columns, its subtree's index lists, the encoded nodes), takes 2 GiB.
export const CHUNK_BYTES_PER_POINT = 150
export const CHUNK_MAX = Math.floor(2 ** 31 / 8 / CHUNK_BYTES_PER_POINT)
// The fewest points a worker takes of a cloud whose chunks are sorted over the pool.
export const RANGE_MIN_POINTS = 1 << 20
export const LOD_MIN_POINTS = 4_000_000 // dense clouds this big get an octree and are drawn through it
const HEADER = 8 // block: Uint32 count, Uint32 payload bytes
const MAX_CHUNK_LEVEL = 12

/**
 * The quantisation of a cloud's positions: an explicit LAS { offset, scale } is kept
 * (exact); otherwise the offset is the bounds' min and the scale the power of ten
 * that spans the extent with about 10⁸ steps (0.01 mm on a 1 km cloud).
 */
export function chooseLayout({ bounds, colour, normals = false, attributes = [], offset, scale }) {
  if (!offset || !scale) {
    const size = Math.max(...[0, 1, 2].map((k) => bounds.max[k] - bounds.min[k])) || 1
    const s = Number(`1e${Math.floor(Math.log10(size / 1e8))}`) // exactly the decimal step
    scale = [s, s, s]
    offset = bounds.min.map((v) => Math.floor(v / s) * s)
  }
  return {
    offset: [...offset],
    scale: [...scale],
    colour: !!colour,
    // Absent without normals: the layout of such an octree is what it was before them.
    ...(normals && { normals: true }),
    attributes: attributes.map((a) => ({ ...a })),
  }
}

/** The chunk level whose cubes hold about `chunkMax / 2` points on 2.5D data. */
export function chunkLevelFor(count, chunkMax = CHUNK_MAX) {
  return Math.min(7, Math.max(0, Math.ceil(Math.log((2 * count) / chunkMax) / Math.log(4))))
}

const goOn = async () => {}

const chunkName = ([l, x, y, z]) => `c${l}-${x}-${y}-${z}`

function block(bytes, count) {
  const out = new Uint8Array(HEADER + bytes.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, count, true)
  dv.setUint32(4, bytes.length, true)
  out.set(bytes, HEADER)
  return out
}

// The files of a chunk: its own, or one a range of the source (in their order).
const filesOf = (chunk) => chunk.files ?? [chunkName(chunk.key)]

// The blocks of a chunk's files, decoded one at a time (bounded reads).
async function* readBlocks(tmp, chunk, layout) {
  for (const name of filesOf(chunk)) {
    const size = await tmp.size(name)
    let off = 0
    while (off < size) {
      const head = await tmp.read(name, off, HEADER)
      const dv = new DataView(head.buffer, head.byteOffset, HEADER)
      const count = dv.getUint32(0, true),
        len = dv.getUint32(4, true)
      const body = await tmp.read(name, off + HEADER, len)
      yield decodeNode(body, count, layout, { as: 'absolute' })
      off += HEADER + len
    }
  }
}
const removeFiles = async (tmp, chunk) => {
  for (const name of filesOf(chunk)) await tmp.remove(name)
}

// Growable columns of points (absolute Float64 positions, colour, octahedral normals,
// attributes).
function columns(layout, capacity) {
  const T = (a) =>
    ({
      uint8: Uint8Array,
      int8: Int8Array,
      uint16: Uint16Array,
      int16: Int16Array,
      uint32: Uint32Array,
      int32: Int32Array,
      float32: Float32Array,
      float64: Float64Array,
    })[a.type]
  const c = {
    count: 0,
    pos: new Float64Array(3 * capacity),
    col: layout.colour ? new Uint8Array(3 * capacity) : null,
    oct: layout.normals ? new Int16Array(2 * capacity) : null,
    attributes: Object.fromEntries(layout.attributes.map((a) => [a.name, new (T(a))(capacity)])),
  }
  c.reserve = (extra) => {
    const need = c.count + extra
    if (3 * need <= c.pos.length) return
    const cap = Math.max(need, Math.ceil((c.pos.length / 3) * 1.5))
    const grow = (arr, per) => {
      const g = new arr.constructor(per * cap)
      g.set(arr.subarray(0, per * c.count))
      return g
    }
    c.pos = grow(c.pos, 3)
    if (c.col) c.col = grow(c.col, 3)
    if (c.oct) c.oct = grow(c.oct, 2)
    for (const k of Object.keys(c.attributes)) c.attributes[k] = grow(c.attributes[k], 1)
  }
  // Append points `idx` of `src` (or all of it).
  c.push = (src, idx = null) => {
    const n = idx ? idx.length : src.count
    c.reserve(n)
    for (let k = 0; k < n; k++) {
      const i = idx ? idx[k] : k,
        j = c.count + k
      c.pos[3 * j] = src.pos[3 * i]
      c.pos[3 * j + 1] = src.pos[3 * i + 1]
      c.pos[3 * j + 2] = src.pos[3 * i + 2]
      if (c.col) {
        c.col[3 * j] = src.col[3 * i]
        c.col[3 * j + 1] = src.col[3 * i + 1]
        c.col[3 * j + 2] = src.col[3 * i + 2]
      }
      if (c.oct) {
        c.oct[2 * j] = src.oct[2 * i]
        c.oct[2 * j + 1] = src.oct[2 * i + 1]
      }
      for (const [name, arr] of Object.entries(c.attributes)) arr[j] = src.attributes[name][i]
    }
    c.count += n
  }
  return c
}

// Point indices of `pts` grouped by the cube (at `level`) they fall in. → Map keyString → { key, idx }
function groupByCube(pts, root, level) {
  const per = 2 ** level,
    cs = root.size / per
  // Float64: the id reaches per³ = 2³⁶ at MAX_CHUNK_LEVEL 12 (exact below 2⁵³).
  const cell = new Float64Array(pts.count)
  const counts = new Map()
  for (let i = 0; i < pts.count; i++) {
    const cx = Math.min(per - 1, Math.max(0, Math.floor((pts.pos[3 * i] - root.min[0]) / cs)))
    const cy = Math.min(per - 1, Math.max(0, Math.floor((pts.pos[3 * i + 1] - root.min[1]) / cs)))
    const cz = Math.min(per - 1, Math.max(0, Math.floor((pts.pos[3 * i + 2] - root.min[2]) / cs)))
    const id = cx + per * (cy + per * cz)
    cell[i] = id
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const groups = new Map()
  for (const [id, n] of counts) {
    const cx = id % per,
      cy = Math.floor(id / per) % per,
      cz = Math.floor(id / (per * per))
    groups.set(id, { key: [level, cx, cy, cz], idx: new Uint32Array(n), fill: 0 })
  }
  for (let i = 0; i < pts.count; i++) {
    const g = groups.get(cell[i])
    g.idx[g.fill++] = i
  }
  return [...groups.values()]
}

/**
 * Build the octree of `source` into `out` (data) using `tmp` (chunk files): the three
 * phases below one after another. The store can run the middle one on the pool instead
 * (each worker a share of the chunks, into a part file of its own: finishLod joins them).
 * opts { chunkMax, leafMax, grid, layout: { offset, scale } (LAS), onProgress(done, total, label),
 *   checkpoint() }
 * → { root, layout, spacing, hierarchy: Uint8Array, bounds (of the points written), stats: {
 *   ranges: { attribute: { min, max } }, classes: { value: count } }, nodeCount, dataBytes,
 *   points, levels, outside? (points beyond `source.bounds`' cube, kept in its edge nodes) }
 */
export async function buildLod(source, tmp, out, opts = {}) {
  const state = await distributeLod(source, tmp, opts)
  const part = await buildChunks(state.chunks, tmp, out, state, opts)
  return finishLod(state, [part], out, opts)
}

/**
 * What a build of `source` (its count, bounds, colour, normals and attributes) is planned
 * in: the quantisation, the root cube and the level of the chunks.
 */
export function lodFrame(source, opts = {}) {
  const { chunkMax = CHUNK_MAX } = opts
  const layout = chooseLayout({ ...source, ...(opts.layout ?? {}) })
  // A quantisation step around the extent: a point quantises to its nearest step, which
  // may lie just past the extent measured from the unquantised points.
  const root = rootCube(
    source.bounds.min.map((v, k) => v - layout.scale[k]),
    source.bounds.max.map((v, k) => v + layout.scale[k]),
  )
  return { layout, root, level: chunkLevelFor(source.count, chunkMax) }
}

/**
 * 1. Every point of `source` (the whole cloud, or a range of it) into the chunk file of its
 * cube in `frame` (lodFrame): `c<key><suffix>`.
 * → { chunks: [{ key, count, files }] (in the order of their first points), ranges,
 *   classes, lo, hi, outside } (plain data)
 */
export async function distributeRange(source, tmp, frame, opts = {}) {
  const { suffix = '', onProgress = () => {}, checkpoint = goOn } = opts
  const { layout, root, level } = frame
  const [ox, oy, oz] = layout.offset,
    [sx, sy, sz] = layout.scale
  const total = source.count

  // Each point goes by its quantised position, so the chunk it lands in is the one its
  // stored coordinates say.
  const chunks = new Map() // name → { key, count, files }
  // Whole-cloud statistics for styling nodes alike (ranges, class counts).
  const ranges = Object.fromEntries(layout.attributes.map((a) => [a.name, { min: Infinity, max: -Infinity }]))
  const classes = {}
  // The extent of the points as written (an edit's output is not its source's extent,
  // a LAS header's is often rounded or stale), and how many fall outside the root cube
  // the build was planned in (a wrong header: stored, but in edge nodes).
  const lo = [Infinity, Infinity, Infinity],
    hi = [-Infinity, -Infinity, -Infinity]
  const cubeHi = [0, 1, 2].map((k) => root.min[k] + root.size)
  let outside = 0
  let done = 0
  for await (const b of source.batches()) {
    await checkpoint()
    for (const [name, r] of Object.entries(ranges)) {
      const arr = b.attributes?.[name]
      if (!arr) continue
      for (let i = 0; i < b.count; i++) {
        const v = arr[i]
        if (v < r.min) r.min = v
        if (v > r.max) r.max = v
      }
      if (name === 'classification') for (let i = 0; i < b.count; i++) classes[arr[i]] = (classes[arr[i]] ?? 0) + 1
    }
    const oct = layout.normals ? (b.oct ?? encodeOctNormals(b.nrm.subarray(0, 3 * b.count))) : null
    const q = { count: b.count, pos: new Float64Array(3 * b.count), col: b.col, oct, attributes: b.attributes }
    for (let i = 0; i < b.count; i++) {
      const x = (q.pos[3 * i] = Math.round((b.pos[3 * i] - ox) / sx) * sx + ox)
      const y = (q.pos[3 * i + 1] = Math.round((b.pos[3 * i + 1] - oy) / sy) * sy + oy)
      const z = (q.pos[3 * i + 2] = Math.round((b.pos[3 * i + 2] - oz) / sz) * sz + oz)
      if (x < lo[0]) lo[0] = x
      if (x > hi[0]) hi[0] = x
      if (y < lo[1]) lo[1] = y
      if (y > hi[1]) hi[1] = y
      if (z < lo[2]) lo[2] = z
      if (z > hi[2]) hi[2] = z
      if (x < root.min[0] || y < root.min[1] || z < root.min[2] || x > cubeHi[0] || y > cubeHi[1] || z > cubeHi[2])
        outside++
    }
    for (const g of groupByCube(q, root, level)) {
      const name = chunkName(g.key) + suffix
      await tmp.append(name, block(encodeNode(q, g.idx, layout), g.idx.length))
      const key = chunkName(g.key)
      const c = chunks.get(key) ?? chunks.set(key, { key: g.key, count: 0, files: [name] }).get(key)
      c.count += g.idx.length
    }
    done += b.count
    onProgress(done, total, msg('progress.label.sortingChunks'))
  }
  return { chunks: [...chunks.values()], ranges, classes, lo, hi, outside }
}

/** What the ranges of a source (distributeRange's results, in their order) hold together. */
export function mergeRanges(parts) {
  const [first, ...rest] = parts
  const chunks = new Map(first.chunks.map((c) => [chunkName(c.key), { ...c, files: [...c.files] }]))
  const { ranges, classes, lo, hi } = structuredClone(first)
  let outside = first.outside
  for (const part of rest) {
    for (const c of part.chunks) {
      const name = chunkName(c.key)
      const known = chunks.get(name)
      if (!known) chunks.set(name, { ...c, files: [...c.files] })
      else {
        known.count += c.count
        known.files.push(...c.files)
      }
    }
    for (const [name, r] of Object.entries(part.ranges)) {
      ranges[name].min = Math.min(ranges[name].min, r.min)
      ranges[name].max = Math.max(ranges[name].max, r.max)
    }
    for (const [value, n] of Object.entries(part.classes)) classes[value] = (classes[value] ?? 0) + n
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k], part.lo[k])
      hi[k] = Math.max(hi[k], part.hi[k])
    }
    outside += part.outside
  }
  return { chunks: [...chunks.values()], ranges, classes, lo, hi, outside }
}

/** Whether a chunk is too big to be built in memory, and can be split. */
export const splitsChunk = (chunk, chunkMax = CHUNK_MAX) => chunk.count > chunkMax && chunk.key[0] < MAX_CHUNK_LEVEL

/**
 * 2. A chunk's points into the files of its children, its own removed.
 * → the children [{ key, count, files }]
 */
export async function splitChunk(chunk, tmp, { layout, root }, { checkpoint = goOn } = {}) {
  const children = new Map()
  for await (const pts of readBlocks(tmp, chunk, layout)) {
    await checkpoint()
    for (const g of groupByCube(pts, root, chunk.key[0] + 1)) {
      const cn = chunkName(g.key)
      await tmp.append(cn, block(encodeNode(pts, g.idx, layout), g.idx.length))
      const c = children.get(cn) ?? children.set(cn, { key: g.key, count: 0, files: [cn] }).get(cn)
      c.count += g.idx.length
    }
  }
  await removeFiles(tmp, chunk)
  return [...children.values()]
}

/**
 * The chunks a build takes, of those the source was distributed in: each too big for
 * memory replaced by its children (`split`), until every chunk fits. In one order,
 * whoever splits: largest first, as a pool's last chunk is then a small one.
 */
export async function fittingChunks(chunks, split, chunkMax = CHUNK_MAX) {
  const queue = [...chunks]
  const ready = []
  while (queue.length) {
    const chunk = queue.pop()
    if (!splitsChunk(chunk, chunkMax)) ready.push(chunk)
    else queue.push(...(await split(chunk)))
  }
  return ready.sort((a, b) => b.count - a.count)
}

/**
 * 1 + 2. Every point of `source` into the chunk file of its cube; a chunk of more than
 * `chunkMax` points re-split into its children's files until every chunk fits in memory.
 * → the build's state (plain data): { layout, root, chunks: [{ key, count, files }],
 *   ranges, classes, lo, hi, outside, total }
 */
export async function distributeLod(source, tmp, opts = {}) {
  const frame = lodFrame(source, opts)
  const { chunks, ...stats } = await distributeRange(source, tmp, frame, opts)
  const ready = await fittingChunks(chunks, (c) => splitChunk(c, tmp, frame, opts), opts.chunkMax)
  return { layout: frame.layout, root: frame.root, chunks: ready, ...stats, total: source.count }
}

// What sources that are the ranges of one cloud are together (lodFrame's input).
function joinedSource(parts) {
  const bounds = structuredClone(parts[0].bounds)
  let count = 0
  for (const part of parts) {
    count += part.count
    for (let k = 0; k < 3; k++) {
      bounds.min[k] = Math.min(bounds.min[k], part.bounds.min[k])
      bounds.max[k] = Math.max(bounds.max[k], part.bounds.max[k])
    }
  }
  return { ...parts[0], count, bounds }
}

/**
 * distributeLod shared out, to the same state (with a chunk's points in a file a range).
 * `ranges`: the source's, in order. `each(items, job)` runs `job(item, index, ...rest)`
 * over the items, side by side or not, and answers in the items' order; `rest` (which
 * worker, say) is handed on to:
 *   describe(range) → { count, bounds, colour, normals, attributes } (a source without
 *     its batches)
 *   distribute(range, frame, suffix) → distributeRange's result
 *   split(chunk, frame) → splitChunk's result
 */
export async function distributeShared(ranges, { each, describe, distribute, split }, opts = {}) {
  const { chunkMax } = opts
  const source = joinedSource(await each(ranges, (range, _, ...rest) => describe(range, ...rest)))
  const frame = lodFrame(source, opts)
  const parts = await each(ranges, (range, i, ...rest) => distribute(range, frame, `.r${i}`, ...rest))
  const { chunks, ...stats } = mergeRanges(parts)
  // The chunks too big for memory, a level of the splitting at a time.
  const splits = new Map()
  for (let due = chunks.filter((c) => splitsChunk(c, chunkMax)); due.length;) {
    const children = await each(due, (chunk, _, ...rest) => split(chunk, frame, ...rest))
    due.forEach((chunk, i) => splits.set(chunk, children[i]))
    due = children.flat().filter((c) => splitsChunk(c, chunkMax))
  }
  const ready = await fittingChunks(chunks, (chunk) => splits.get(chunk), chunkMax)
  return { layout: frame.layout, root: frame.root, chunks: ready, ...stats, total: source.count }
}

/**
 * 3. Chunks of a distributed build (distributeLod's `chunks`, or a share of them): each
 * read, its subtree built in memory, every node below the chunk root written to `out`.
 * → { entries: [{ key, count, offset (in `out`), length }], roots: [{ key, hasChildren,
 *   points: { count, pos, col, attributes } (the chunk root's: a grid subsample) }] }
 */
export async function buildChunks(chunks, tmp, out, state, opts = {}) {
  const { grid = GRID, onProgress = () => {}, checkpoint = goOn } = opts
  const { layout, root } = state
  const entries = [],
    roots = []
  const total = chunks.reduce((a, c) => a + c.count, 0)
  let built = 0
  for (const chunk of chunks) {
    const pts = columns(layout, chunk.count)
    for await (const part of readBlocks(tmp, chunk, layout)) {
      await checkpoint()
      pts.push(part)
    }
    await removeFiles(tmp, chunk)
    const all = Uint32Array.from({ length: pts.count }, (_, i) => i)
    const sub = buildSubtree(pts, all, root, chunk.key, { leafMax: opts.leafMax, grid })
    for (let k = 1; k < sub.length; k++) {
      await checkpoint()
      const n = sub[k]
      const bytes = encodeNode(pts, n.idx, layout)
      entries.push({ key: n.key, count: n.idx.length, offset: await out.write(bytes), length: bytes.length })
    }
    // The chunk root's points stay for the lift; its children are known now.
    const kept = columns(layout, sub[0].idx.length)
    kept.push(pts, sub[0].idx)
    roots.push({
      key: chunk.key,
      hasChildren: sub.length > 1,
      points: { count: kept.count, pos: kept.pos, col: kept.col, oct: kept.oct, attributes: kept.attributes },
    })
    built += chunk.count
    onProgress(built, total, msg('progress.label.buildingOctree'))
  }
  return { entries, roots }
}

/**
 * 4. The levels above the chunks, lifted from the chunk roots of every part
 * (buildChunks' results, their node bytes already in `out` at `base` + their offsets),
 * written to `out`; then the hierarchy. → buildLod's result
 */
export async function finishLod(state, parts, out, opts = {}) {
  const { grid = GRID, checkpoint = goOn } = opts
  const { layout, root, ranges, classes, lo, hi, outside } = state
  const entries = []
  const kept = columns(layout, 1 << 16)
  const roots = new Map()
  for (const part of parts) {
    const base = part.base ?? 0
    for (const e of part.entries) entries.push(base ? { ...e, offset: e.offset + base } : e)
    for (const r of part.roots) {
      const start = kept.count
      kept.push(r.points)
      roots.set(keyString(r.key), {
        key: r.key,
        idx: Uint32Array.from({ length: kept.count - start }, (_, i) => start + i),
        hasChildren: r.hasChildren,
      })
    }
  }
  const keptPts = { count: kept.count, pos: kept.pos, col: kept.col, oct: kept.oct, attributes: kept.attributes }
  liftLevels(keptPts, roots, root, { grid })
  for (const n of roots.values()) {
    await checkpoint()
    const childOf = n.hasChildren ?? true // lifted parents always have children
    if (!n.idx.length && !childOf) continue
    const bytes = n.idx.length ? encodeNode(keptPts, n.idx, layout) : new Uint8Array(0)
    entries.push({
      key: n.key,
      count: n.idx.length,
      offset: bytes.length ? await out.write(bytes) : 0,
      length: bytes.length,
    })
  }

  // Parents before children, then by position: the reader's walk order.
  entries.sort((a, b) => a.key[0] - b.key[0] || a.key[3] - b.key[3] || a.key[2] - b.key[2] || a.key[1] - b.key[1])
  let dataBytes = 0,
    points = 0,
    levels = 0
  for (const e of entries) {
    dataBytes += e.length
    points += e.count
    levels = Math.max(levels, e.key[0] + 1)
  }
  for (const r of Object.values(ranges))
    if (r.min > r.max) {
      r.min = 0
      r.max = 1
    }
  const bounds = points ? { min: lo, max: hi } : { min: [...root.min], max: root.min.map((v) => v + root.size) }
  return {
    root,
    layout,
    spacing: root.size / grid,
    hierarchy: encodeHierarchy(entries),
    bounds,
    stats: { ranges, classes },
    nodeCount: entries.length,
    dataBytes,
    points,
    levels,
    ...(outside ? { outside } : {}),
  }
}
