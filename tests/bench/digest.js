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

/**
 * One photo's features: every column of its keypoints (the store's Float32 rows: position,
 * normalised position, scale, response), their colours and the descriptors. `about`: what its
 * image record says of them.
 */
export async function keypointsDigest({ data, rgb = null, descriptors = null, about = null }) {
  return partsDigest({ data: data ?? null, rgb, descriptors, about })
}

/**
 * One pair as the match document stores it: its matches ([ia, ib, ia, ib …]), fundamental
 * matrix, raw and inlier counts, the excluded and weak flags and the H/F ratio, turned so
 * that the photo first by name is the first: the digest does not depend on which way the
 * pair was stored. → [pair name, digest]
 */
export async function pairDigest({ nameA, nameB, matches, F, ...entry }) {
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
  const stored = {
    counts: [entry.rawCount ?? 0, entry.inlierCount ?? 0],
    excluded: entry.enabled === false,
    weak: !!entry.weak,
    hf: Number.isFinite(entry.hfRatio) ? Math.fround(entry.hfRatio) : null,
  }
  return [`${a}|${b}`, await partsDigest({ matches: sorted, F: turned, ...stored })]
}

/**
 * The check of a sparse model's pairs against it (pairAgreement.js), its rows by the names
 * of their photos.
 */
function pairCheckRows({ version, epiTolPx, uuids, a, b, held, ...columns }, names) {
  const nameOf = (i) => (i < 0 ? null : (names?.get(uuids[i]) ?? uuids[i]))
  const rows = Array.from(a, (_, i) => {
    const values = Object.entries(columns).map(([key, column]) => [key, column[i]])
    return canonicalJson({
      ...Object.fromEntries(values),
      pair: [nameOf(a[i]), nameOf(b[i])].sort(),
      held: nameOf(held[i]),
    })
  })
  return { version, epiTolPx, rows: rows.sort() }
}

/**
 * A sparse model. cameras: [{ name, …pose and lens }]; points: the store's columns
 * (pos, col, colorMask, vcount, vcam, vkp, and vx, vy: the pixel of each observation);
 * viewNames: the photo name of each camera index vcam uses; pairCheck: its pairs checked
 * against it; about: what else is saved with it. The points count in their stored order,
 * each track as a set.
 */
export async function sparseDigest({ cameras, points, viewNames, pairCheck = null, about = null }, names = null) {
  const sorted = [...viewNames].sort()
  const rank = viewNames.map((name) => sorted.indexOf(name))
  const { vcount, vcam, vkp, vx = null, vy = null } = points
  const total = vcount.reduce((a, n) => a + n, 0)
  const tracks = new Uint32Array(2 * total)
  const pixels = vx && vy ? new Float32Array(2 * total) : null
  let at = 0
  for (let i = 0, k = 0; i < vcount.length; i++) {
    const views = []
    for (let end = k + vcount[i]; k < end; k++) views.push([rank[vcam[k]], vkp[k], k])
    views.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    for (const [cam, kp, from] of views) {
      if (pixels) pixels.set([vx[from], vy[from]], at)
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
      pixels,
      pairCheck: pairCheck && pairCheckRows(pairCheck, names),
      about,
    },
    names,
  )
}

/** The model of a run and the ones it could not join to it, in whatever order those are kept. */
export const modelsDigest = (main, secondary) => partsDigest({ main, secondary: [...secondary].sort() })

/** What a stage added to a list, also in the place (and with the id) of what it replaced. */
export function addedTo(before, after, wanted = () => true) {
  const known = new Set(before)
  return after.find((item) => !known.has(item) && wanted(item)) ?? null
}

/**
 * A mesh: its geometry and vertex colours, and with `pages` (the decoded pages of its
 * atlas) its texture.
 */
export async function meshContentDigest({ pos, idx, col = null, uv = null, groups = null }, pages = null) {
  const geometry = { pos: pos ?? null, idx: idx ?? null, col }
  return partsDigest(pages ? { ...geometry, uv, groups, pages } : geometry)
}

// Spreads a 32-bit lane (the finaliser of MurmurHash3).
function fmix(h) {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

/**
 * A point cloud as a set: each point's values (position, colour, normal, attributes) are
 * hashed to 64 bits and the hashes added, so the order of the points (and of the workers
 * that made them) does not count, while a point twice does. `add` takes the cloud in
 * pieces, all with the same columns.
 */
export function createPointSet() {
  let points = 0,
    types = null,
    lo = 0,
    hi = 0
  return {
    add({ count, pos, col = null, nrm = null, attributes = null }) {
      const columns = [
        ['pos', pos, 3],
        ['col', col, 3],
        ['nrm', nrm, 3],
        ...Object.entries(attributes ?? {})
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, values]) => [name, values, 1]),
      ]
        .filter(([, a]) => a)
        .map(([name, a, per]) => ({
          name,
          bytes: new Uint8Array(a.buffer, a.byteOffset, a.byteLength),
          size: per * a.BYTES_PER_ELEMENT,
          type: a.constructor.name,
        }))
      const now = columns.map((c) => `${c.name}:${c.type}`)
      types ??= now
      if (now.join() !== types.join()) throw new Error(`a point set of ${types} cannot take ${now}`)
      points += count
      const width = columns.reduce((n, c) => n + c.size, 0)
      const words = new Uint32Array(Math.ceil(width / 4))
      const record = new Uint8Array(words.buffer)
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
    },
    /** `about`: what the points have in common, digested with them. */
    digest: (about = null) => partsDigest({ count: points, columns: types, sum: [hi, lo], about }),
  }
}

export function pointSetDigest(cloud) {
  const set = createPointSet()
  set.add(cloud)
  return set.digest()
}
