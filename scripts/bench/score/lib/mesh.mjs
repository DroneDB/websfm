// Triangle meshes from PLY (ASCII or binary) and OBJ files → { pos: Float64Array(3n),
// idx: Uint32Array(3m) }; faces of more corners are cut into a fan. Also the footprint
// that two surfaces share, seen from above.

import { createReadStream } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { convexHull } from '../../../../src/core/ocr/quad.js'
import { meshTopology, triangleComponents } from '../../../../src/core/products/meshTopology.js'

const SIZES = { char: 1, uchar: 1, short: 2, ushort: 2, int: 4, uint: 4, float: 4, double: 8 }
const ALIASES = { int8: 'char', uint8: 'uchar', int16: 'short', uint16: 'ushort', int32: 'int', uint32: 'uint' }
Object.assign(ALIASES, { float32: 'float', float64: 'double' })
const READ = {
  char: (b, o) => b.readInt8(o),
  uchar: (b, o) => b.readUInt8(o),
  short: (b, o) => b.readInt16LE(o),
  ushort: (b, o) => b.readUInt16LE(o),
  int: (b, o) => b.readInt32LE(o),
  uint: (b, o) => b.readUInt32LE(o),
  float: (b, o) => b.readFloatLE(o),
  double: (b, o) => b.readDoubleLE(o),
}

function mesh(pos, idx, path) {
  if (!pos.length || !idx.length) throw new Error(`${path} holds no triangles`)
  return { pos: Float64Array.from(pos), idx: Uint32Array.from(idx) }
}

const fan = (idx, corners) => {
  for (let i = 2; i < corners.length; i++) idx.push(corners[0], corners[i - 1], corners[i])
}

async function plyHeader(path) {
  const file = await open(path)
  const head = Buffer.alloc(1 << 16)
  const { bytesRead } = await file.read(head, 0, head.length, 0)
  await file.close()
  const text = head.subarray(0, bytesRead).toString('latin1')
  const end = /end_header\r?\n/.exec(text)
  if (!text.startsWith('ply') || !end) throw new Error(`${path} is not a PLY file`)
  let format = null
  const elements = []
  for (const line of text.slice(0, end.index).split(/\r?\n/)) {
    const w = line.trim().split(/\s+/)
    if (w[0] === 'format') format = w[1]
    else if (w[0] === 'element') elements.push({ name: w[1], count: Number(w[2]), props: [] })
    else if (w[0] === 'property') {
      const type = (t) => ALIASES[t] ?? t
      elements
        .at(-1)
        .props.push(
          w[1] === 'list' ? { list: type(w[2]), type: type(w[3]), name: w[4] } : { type: type(w[1]), name: w[2] },
        )
    }
  }
  return { format, elements, start: end.index + end[0].length }
}

export async function readPly(path) {
  const { format, elements, start } = await plyHeader(path)
  if (format !== 'ascii' && format !== 'binary_little_endian') throw new Error(`${path}: PLY format ${format}`)
  const pos = [],
    idx = []
  const buf = await readFile(path)
  let at = start
  const lines = format === 'ascii' ? buf.subarray(start).toString('latin1').split(/\r?\n/) : null
  let line = 0
  for (const el of elements) {
    const xyz = ['x', 'y', 'z'].map((n) => el.props.findIndex((p) => p.name === n))
    for (let i = 0; i < el.count; i++) {
      let values
      if (lines) {
        const w = lines[line++].trim().split(/\s+/).map(Number)
        let k = 0
        values = el.props.map((p) => (p.list ? w.slice(k + 1, (k += 1 + w[k])) : w[k++]))
      } else {
        values = el.props.map((p) => {
          if (!p.list) {
            const v = READ[p.type](buf, at)
            at += SIZES[p.type]
            return v
          }
          const n = READ[p.list](buf, at)
          at += SIZES[p.list]
          const out = []
          for (let j = 0; j < n; j++, at += SIZES[p.type]) out.push(READ[p.type](buf, at))
          return out
        })
      }
      if (el.name === 'vertex') pos.push(values[xyz[0]], values[xyz[1]], values[xyz[2]])
      else if (el.name === 'face') fan(idx, values[el.props.findIndex((p) => p.list)])
    }
  }
  return mesh(pos, idx, path)
}

export async function readObj(path) {
  const pos = [],
    idx = []
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    if (line.startsWith('v ')) {
      const w = line.split(/\s+/)
      pos.push(Number(w[1]), Number(w[2]), Number(w[3]))
    } else if (line.startsWith('f ')) {
      const n = pos.length / 3
      fan(
        idx,
        line
          .trim()
          .split(/\s+/)
          .slice(1)
          .map((c) => {
            const v = parseInt(c, 10)
            return v < 0 ? n + v : v - 1
          }),
      )
    }
  }
  return mesh(pos, idx, path)
}

export const readMesh = (path) => (/\.obj$/i.test(path) ? readObj(path) : readPly(path))

/** The mesh with every vertex through `fn([x, y, z]) → [x, y, z]`. */
export function mapVertices({ pos, idx }, fn) {
  const out = new Float64Array(pos.length)
  for (let i = 0; i < pos.length; i += 3) out.set(fn([pos[i], pos[i + 1], pos[i + 2]]), i)
  return { pos: out, idx }
}

/** The convex outline, seen from above, of packed xyz points. */
export function outline(pos) {
  const n = pos.length / 3
  // Past two million points the outline is that of an even sample of them, which lies
  // inside the true one by about one point spacing.
  const step = Math.max(1, Math.ceil(n / 2_000_000))
  const points = []
  for (let i = 0; i < n; i += step) points.push([pos[3 * i], pos[3 * i + 1]])
  return convexHull(points)
}

export function inside(hull, x, y, tolerance = 1e-6) {
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i],
      b = hull[(i + 1) % hull.length]
    const ex = b[0] - a[0],
      ey = b[1] - a[1]
    if (ex * (y - a[1]) - ey * (x - a[0]) < -tolerance * Math.hypot(ex, ey)) return false
  }
  return hull.length >= 3
}

/** The packed points that lie inside every outline. */
export function cropPoints(pos, hulls) {
  const out = new Float64Array(pos.length)
  let n = 0
  for (let i = 0; i < pos.length; i += 3) {
    if (!hulls.every((h) => inside(h, pos[i], pos[i + 1]))) continue
    out[n++] = pos[i]
    out[n++] = pos[i + 1]
    out[n++] = pos[i + 2]
  }
  return out.subarray(0, n)
}

// The share of a surface's edges, and of its area seen from above, that may face the other
// way: a few folded triangles of a real mesh do not turn a median.
const MAX_FACING_AWAY = 0.01

/**
 * The mesh with its faces turned upwards, so that a signed distance is positive above it.
 * Throws when they do not all face one side: the sign would then mean nothing.
 */
export function facingUp(mesh) {
  const { inconsistentEdges, edges } = meshTopology(mesh)
  const { compOfTri, nComp } = triangleComponents(mesh)
  // The area of each piece on the ground plane, positive where it faces up.
  const plan = new Float64Array(nComp)
  const { pos, idx } = mesh
  for (let t = 0; t < compOfTri.length; t++) {
    if (compOfTri[t] < 0) continue
    const [a, b, c] = [3 * idx[3 * t], 3 * idx[3 * t + 1], 3 * idx[3 * t + 2]]
    plan[compOfTri[t]] +=
      ((pos[b] - pos[a]) * (pos[c + 1] - pos[a + 1]) - (pos[b + 1] - pos[a + 1]) * (pos[c] - pos[a])) / 2
  }
  let up = 0,
    down = 0
  for (const v of plan) {
    if (v > 0) up += v
    else down -= v
  }
  if (inconsistentEdges > MAX_FACING_AWAY * edges || !(Math.min(up, down) <= MAX_FACING_AWAY * (up + down)))
    throw new Error(
      `the faces of the surface do not all face one side (${inconsistentEdges} of ${edges} edges join opposite faces, ` +
        `${up.toFixed(1)} of ${(up + down).toFixed(1)} units² face up): no signed distance to it`,
    )
  if (up > down) return mesh
  const turned = idx.slice()
  for (let i = 0; i < turned.length; i += 3) [turned[i + 1], turned[i + 2]] = [idx[i + 2], idx[i + 1]]
  return { pos, idx: turned }
}
