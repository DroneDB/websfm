// Digests of the pipeline's outputs: SHA-256 (WebCrypto) over the values of a product,
// written `sha256:<hex>`. Two runs give the same digest exactly when the outputs are the
// same: things are keyed by photo name, never by the random ids of a project, and what a
// split over workers may reorder (the points of a dense cloud) is summed, not chained.
// Plain data in: the bench page reads the products, plain Node tests this.

// Large buffers are hashed a piece at a time (WebCrypto has no running hash, and takes no
// shared memory), so no piece is larger than this.
const CHUNK = 4 * 2 ** 20

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
const sha = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes))
const shaText = async (text) => `sha256:${await sha(new TextEncoder().encode(text))}`

/** The digest of a typed array's (or ArrayBuffer's) bytes. */
export async function bytesDigest(data) {
  if (data == null) return 'none'
  const bytes = ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data)
  const shared = typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer
  const parts = []
  for (let off = 0; off === 0 || off < bytes.length; off += CHUNK) {
    const piece = bytes.subarray(off, off + CHUNK)
    parts.push(await sha(shared ? piece.slice() : piece))
  }
  return shaText(`${bytes.length}:${parts.join('')}`)
}

/**
 * JSON with its keys sorted, so equal values give equal text. A string that `names` maps
 * (an image's id) is written as its name.
 */
export function canonicalJson(value, names = null) {
  if (typeof value === 'string') return JSON.stringify(names?.get(value) ?? value)
  if (ArrayBuffer.isView(value) || Array.isArray(value))
    return `[${Array.from(value, (v) => canonicalJson(v, names)).join(',')}]`
  if (value instanceof Map) return canonicalJson(Object.fromEntries(value), names)
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .map((k) => [names?.get(k) ?? k, k])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    return `{${keys.map(([name, k]) => `${JSON.stringify(name)}:${canonicalJson(value[k], names)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * The digest of named parts, in the order given. A typed array is hashed by its type and
 * bytes, anything else as canonical JSON.
 */
export async function partsDigest(parts, names = null) {
  const lines = []
  for (const [label, value] of Object.entries(parts)) {
    const text = ArrayBuffer.isView(value)
      ? `${value.constructor.name}:${await bytesDigest(value)}`
      : canonicalJson(value ?? null, names)
    lines.push(`${label}=${text}`)
  }
  return shaText(lines.join('\n'))
}

/** The digest of items that have a name, whatever order they come in: [[name, digest]]. */
export async function keyedDigest(entries) {
  const lines = entries.map(([name, digest]) => `${JSON.stringify(name)}=${digest}`).sort()
  return shaText(lines.join('\n'))
}

/** One photo's keypoints (the store's Float32 rows, `stride` wide) and descriptors. */
export async function keypointsDigest({ data, stride, descriptors }) {
  const n = data ? Math.floor(data.length / stride) : 0
  // Position and scale (columns x, y, …, scale); the orientation is not stored, it shows
  // in the descriptors.
  const posScale = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    const o = stride * i
    posScale[3 * i] = data[o]
    posScale[3 * i + 1] = data[o + 1]
    posScale[3 * i + 2] = data[o + 4]
  }
  return partsDigest({ count: n, posScale, descriptors: descriptors ?? null })
}

/**
 * One pair's matches ([ia, ib, ia, ib …]) and fundamental matrix, turned so that the
 * photo first by name is the first: the digest does not depend on which way the pair
 * was stored. → [pair name, digest]
 */
export async function pairDigest({ nameA, nameB, matches, F }) {
  const swap = nameA > nameB
  const tuples = new Uint32Array(matches?.length ?? 0)
  for (let i = 0; i + 1 < tuples.length; i += 2) {
    tuples[i] = matches[i + (swap ? 1 : 0)]
    tuples[i + 1] = matches[i + (swap ? 0 : 1)]
  }
  // The stored order follows the first photo's keypoints: sorted, so it does not matter
  // which photo that was.
  const order = Array.from({ length: tuples.length >> 1 }, (_, k) => k).sort(
    (a, b) => tuples[2 * a] - tuples[2 * b] || tuples[2 * a + 1] - tuples[2 * b + 1],
  )
  const sorted = new Uint32Array(tuples.length)
  order.forEach((k, at) => sorted.set(tuples.subarray(2 * k, 2 * k + 2), 2 * at))
  const turned = F
    ? Float64Array.from({ length: 9 }, (_, i) => (swap ? F[i % 3][(i / 3) | 0] : F[(i / 3) | 0][i % 3]))
    : null
  const [a, b] = swap ? [nameB, nameA] : [nameA, nameB]
  return [`${a}|${b}`, await partsDigest({ matches: sorted, F: turned })]
}

/**
 * A sparse model. cameras: [{ name, …pose and lens }]; points: the store's columns
 * (pos, col, colorMask, vcount, vcam, vkp); viewNames: the photo name of each camera
 * index vcam uses. The points count in their stored order, each track as a set.
 */
export async function sparseDigest({ cameras, points, viewNames }, names = null) {
  const sorted = [...viewNames].sort()
  const rank = viewNames.map((name) => sorted.indexOf(name))
  const { vcount, vcam, vkp } = points
  const total = vcount.reduce((a, n) => a + n, 0)
  const tracks = new Uint32Array(2 * total)
  let at = 0
  for (let i = 0, k = 0; i < vcount.length; i++) {
    const views = []
    for (let end = k + vcount[i]; k < end; k++) views.push([rank[vcam[k]], vkp[k]])
    views.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    for (const [cam, kp] of views) {
      tracks[at++] = cam
      tracks[at++] = kp
    }
  }
  return partsDigest(
    {
      cameras: [...cameras].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      viewNames: sorted,
      pos: points.pos,
      col: points.col ?? null,
      colorMask: points.colorMask ?? null,
      vcount,
      tracks,
    },
    names,
  )
}

// Spreads a 32-bit lane (the finaliser of MurmurHash3).
function fmix(h) {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

/**
 * A point cloud as a set: each point's position, colour and normal are hashed to 64 bits
 * and the hashes added, so the order of the points (and of the workers that made them)
 * does not count, while a point twice does.
 */
export async function pointSetDigest({ count, pos, col = null, nrm = null }) {
  const columns = [pos, col, nrm].filter(Boolean).map((a) => ({
    bytes: new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
    size: 3 * a.BYTES_PER_ELEMENT,
    type: a.constructor.name,
  }))
  const width = columns.reduce((n, c) => n + c.size, 0)
  const words = new Uint32Array(Math.ceil(width / 4))
  const record = new Uint8Array(words.buffer)
  let lo = 0,
    hi = 0
  for (let i = 0; i < count; i++) {
    let off = 0
    for (const { bytes, size } of columns) {
      for (let k = 0; k < size; k++) record[off + k] = bytes[i * size + k]
      off += size
    }
    let a = 0x811c9dc5,
      b = 0x9747b28c
    for (let w = 0; w < words.length; w++) {
      a = Math.imul(a ^ words[w], 16777619)
      b = Math.imul(b ^ ((words[w] << 15) | (words[w] >>> 17)), 0x5bd1e995)
    }
    a = fmix(a)
    b = fmix(b ^ a)
    const sum = lo + a
    lo = sum >>> 0
    hi = (hi + b + (sum > 0xffffffff ? 1 : 0)) >>> 0
  }
  return partsDigest({ count, columns: columns.map((c) => c.type), sum: [hi, lo] })
}
