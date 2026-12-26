// An orthophoto's source photos, each decoded at most once in a run, whatever the number
// of workers and blocks that take colour from it. The broker says who decodes: the first
// that asks for a photo, and everyone after waits for that one. What it made of the photo
// (its cut, orthoCrops.js) stays in memory, or in a temporary file where the memory for the
// photos is full, until the last group of blocks that reads it is done.
//
// One broker serves the run: in the worker for a run of one worker, on the page for a
// split one (stores/reconstruction/productRuns.js). Each worker has a client. Pure.

import { cutPhoto } from './orthoCrops.js'

/**
 * `uses`: per photo (map index), how many groups of blocks read it (a Map); `limitBytes`:
 * the memory for the photos; `expected(mi)`: what a photo's cut takes, before it is made.
 * `ask(mi)` → a promise of { own: true, spill } (the caller decodes and then calls `put`
 * or `giveUp`; `spill`: its cut goes to a file), or { value } (what `put` was given; null
 * for a photo that cannot be decoded).
 */
export function createPhotoBroker({ uses, limitBytes = Infinity, expected = () => 0 }) {
  const left = new Map(uses)
  const entries = new Map() // mi → { value, bytes, ready, waiting }
  let held = 0,
    peakBytes = 0
  const count = (bytes) => {
    held += bytes
    peakBytes = Math.max(peakBytes, held)
  }
  const drop = (mi) => {
    const e = entries.get(mi)
    if (!e?.ready) return
    entries.delete(mi)
    count(-e.bytes)
  }
  // The photo is the asker's to decode; its expected size is taken at once, so that several
  // decodes under way do not all count on the same room.
  const own = (e, mi) => {
    const bytes = expected(mi)
    const spill = held + bytes > limitBytes
    e.bytes = spill ? 0 : bytes
    count(e.bytes)
    return { own: true, spill }
  }
  return {
    ask(mi) {
      const e = entries.get(mi)
      if (!e) {
        const fresh = { value: null, bytes: 0, ready: false, waiting: [] }
        entries.set(mi, fresh)
        return Promise.resolve(own(fresh, mi))
      }
      if (e.ready) return Promise.resolve({ value: e.value })
      return new Promise((resolve) => e.waiting.push(resolve))
    },
    /** The photo is ready: `value` goes to everyone who asks, `bytes` of it are in memory. */
    put(mi, value, bytes = 0) {
      const e = entries.get(mi)
      count(bytes - e.bytes)
      Object.assign(e, { value, bytes, ready: true })
      for (const resolve of e.waiting.splice(0)) resolve({ value })
    },
    /** The decode failed for now (no memory): the next that waits, or asks, tries it. */
    giveUp(mi) {
      const e = entries.get(mi)
      count(-e.bytes)
      e.bytes = 0
      const next = e.waiting.shift()
      if (next) next(own(e, mi))
      else entries.delete(mi)
    },
    /** A group of blocks that read these photos is done. */
    used(list) {
      for (const mi of list) {
        const n = (left.get(mi) ?? 0) - 1
        left.set(mi, n)
        if (n <= 0) drop(mi)
      }
    },
    held: () => held,
    peakBytes: () => peakBytes,
  }
}

/** How many of `groups` (lists of map indices) name each photo: a broker's `uses`. */
export function countUses(groups) {
  const uses = new Map()
  for (const list of groups) for (const mi of list) uses.set(mi, (uses.get(mi) ?? 0) + 1)
  return uses
}

/**
 * A worker's side. `decode(mi, m, mapPxPerCell, opts)` → the decoded photo or null (the
 * depth map's own colour stands in); `needs`: what is read of each photo (createNeeds; null:
 * all of it); `mapOf(mi, m, cut)`: the depth-map pixel → photo pixel function of a photo
 * another worker decoded (without it, `cut.map`); `alloc`: the array a cut is made in;
 * `spill`: { write(mi, bytes) → a handle, read(handle) → bytes }, or null.
 */
export function createPhotoClient({
  broker,
  decode,
  needs = null,
  mapOf = null,
  alloc,
  spill = null,
  warn = () => {},
}) {
  const counts = { decoded: 0, again: 0, spilled: 0, spilledBytes: 0, spillReads: 0 }
  const whole = new Map() // photos a sample missed in: decoded again and kept whole
  const attach = (mi, m, value, data, ownBytes) => ({
    ...value,
    data,
    mi,
    ownBytes,
    map: mapOf ? mapOf(mi, m, value) : value.map,
  })
  async function decodeOnce(mi, m, per, opts, toFile) {
    const photo = await decode(mi, m, per, opts)
    if (!photo) {
      await broker.put(mi, null, 0)
      return null
    }
    counts.decoded++
    const cut = cutPhoto(photo, needs ? needs.of(mi) : null, m, toFile ? undefined : alloc)
    const { data, ...value } = { ...cut, scale: photo.scale ?? null, ...(mapOf ? {} : { map: photo.map ?? null }) }
    if (toFile && spill) {
      try {
        value.file = await spill.write(mi, data)
        counts.spilled++
        counts.spilledBytes += data.byteLength
      } catch (err) {
        warn(`keeping a photo in memory, as its temporary file could not be written (${err?.message ?? err})`)
      }
    }
    if (value.file == null) value.data = data
    await broker.put(mi, value, value.file == null ? data.byteLength : 0)
    return attach(mi, m, value, data, value.file == null ? 0 : data.byteLength)
  }
  return {
    counts,
    /** The photo of map `m` for the colour passes, or null. `ownBytes`: what this worker
     *  holds of it beside the broker's. */
    async get(mi, m, per, opts) {
      if (whole.has(mi)) return whole.get(mi)
      const ticket = await broker.ask(mi)
      if (ticket.own) {
        try {
          return await decodeOnce(mi, m, per, opts, ticket.spill)
        } catch (err) {
          await broker.giveUp(mi)
          throw err
        }
      }
      const { value } = ticket
      if (!value) return null
      if (value.file == null) return attach(mi, m, value, value.data, 0)
      counts.spillReads++
      const data = await spill.read(value.file)
      return attach(mi, m, value, data, data.byteLength)
    },
    /** A sample fell outside the photo's cut (CutMiss): from now on this worker reads the
     *  whole photo, decoded again. */
    async widen(mi, m, per) {
      counts.again++
      warn(`photo ${mi + 1} is decoded again, whole: a cell reads outside the part that was kept`)
      const photo = await decode(mi, m, per)
      whole.set(mi, photo && { ...photo, mi })
    },
    used: (list) => broker.used(list),
  }
}
