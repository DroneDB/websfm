// An orthophoto's source photos, each decoded at most once in a run, whatever the number
// of workers and blocks that take colour from it. The broker says who decodes: the first
// that asks for a photo, and everyone after waits for that one. What it made of the photo
// (its cut, orthoCrops.js) stays in memory, or in a temporary file where the memory for the
// photos is full, until the last group of blocks that reads it is done.
//
// No run can stand still over its photos, in whatever order the workers take the groups and
// ask ahead. The broker never holds an owner back: with the memory full it says "to a file".
// An owner has asked for nothing else in that load: it decodes, writes, and puts or gives up
// the photo, and those who wait for it wait for that alone. A photo is counted out only once
// it is there and its last group is done, so none is freed under a reader or decoded twice.
//
// One broker serves the run: in the worker for a run of one worker, on the page for a
// split one (stores/reconstruction/productRuns.js). Each worker has a client. Of a cut in
// shared memory the page's broker knows the size alone: the workers hand it to each other
// (createCutExchange). Pure.

import { isBufferAllocationFailure } from '../bufferLimit.js'
import { cutLayout, cutPhoto } from './orthoCrops.js'
import { orthoStorageError } from './orthoMemory.js'

/**
 * `uses`: per photo (map index), how many groups of blocks read it (a Map); `limitBytes`:
 * the memory for the photos; `expected(mi)`: what a photo's cut takes, before it is made.
 * `ask(mi)` → a promise of { own: true, spill, bytes } (the caller decodes and then calls
 * `put` or `giveUp`; `spill`: its cut goes to a file; `bytes`: what is counted for it in
 * memory), or { value } (what `put` was given; null for a photo that cannot be decoded).
 * `ask(mi, by)`: `by` names the asker in `state()`, whose times are of the clock `now`.
 * `onDrop(mi, by)`: no group reads the photo any more, which `by` decoded and kept in memory.
 */
export function createPhotoBroker({
  uses,
  limitBytes = Infinity,
  expected = () => 0,
  now = () => performance.now(),
  onDrop = () => {},
}) {
  const left = new Map(uses)
  const entries = new Map() // mi → { value, bytes, ready, waiting, by, since }
  let held = 0,
    peakBytes = 0,
    asked = 0
  const count = (bytes) => {
    held += bytes
    peakBytes = Math.max(peakBytes, held)
  }
  const drop = (mi) => {
    const e = entries.get(mi)
    if (!e?.ready) return
    entries.delete(mi)
    count(-e.bytes)
    if (e.value && e.value.file == null) onDrop(mi, e.by)
  }
  // The photo is the asker's to decode; its expected size is taken at once, so that several
  // decodes under way do not all count on the same room.
  const own = (e, mi, by) => {
    e.by = by
    e.since = now()
    const bytes = expected(mi)
    const spill = held + bytes > limitBytes
    e.bytes = spill ? 0 : bytes
    count(e.bytes)
    return { own: true, spill, bytes: e.bytes }
  }
  return {
    ask(mi, by = null) {
      const e = entries.get(mi)
      asked++
      if (!e) {
        const fresh = { value: null, bytes: 0, ready: false, waiting: [], by, since: 0 }
        entries.set(mi, fresh)
        return Promise.resolve(own(fresh, mi, by))
      }
      if (e.ready) return Promise.resolve({ value: e.value })
      return new Promise((resolve) => e.waiting.push({ resolve, by }))
    },
    /** Its decoder knows what the photo takes: whether that fits in the memory, and then it
     *  is counted. */
    fits(mi, bytes) {
      const e = entries.get(mi)
      const room = held - e.bytes + bytes <= limitBytes
      count((room ? bytes : 0) - e.bytes)
      e.bytes = room ? bytes : 0
      return room
    },
    /** The photo is ready: `value` goes to everyone who asks, `bytes` of it are in memory. */
    put(mi, value, bytes = 0) {
      const e = entries.get(mi)
      count(bytes - e.bytes)
      Object.assign(e, { value, bytes, ready: true })
      for (const { resolve } of e.waiting.splice(0)) resolve({ value })
    },
    /** The decode failed for now (no memory): the next that waits, or asks, tries it. */
    giveUp(mi) {
      const e = entries.get(mi)
      count(-e.bytes)
      e.bytes = 0
      const next = e.waiting.shift()
      if (next) next.resolve(own(e, mi, next.by))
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
    /** For a run that stands still (orthoWatch.js): how often a photo was asked for, those
     *  being decoded, those that are there, and the memory they take. */
    state() {
      const all = [...entries]
      return {
        asked,
        decoding: all.filter(([, e]) => !e.ready).map(([photo, e]) => ({ photo, worker: e.by, ms: now() - e.since })),
        ready: all.filter(([, e]) => e.ready).map(([photo]) => photo),
        bytes: held,
      }
    },
  }
}

/** How many of `groups` (lists of map indices) name each photo: a broker's `uses`. */
export function countUses(groups) {
  const uses = new Map()
  for (const list of groups) for (const mi of list) uses.set(mi, (uses.get(mi) ?? 0) + 1)
  return uses
}

/** A channel between every two of `n` workers. → per worker, its ports to the others */
export function linkWorkers(n) {
  const ports = Array.from({ length: n }, () => [])
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++) {
      const { port1, port2 } = new MessageChannel()
      ports[a].push(port1)
      ports[b].push(port2)
    }
  return ports
}

/**
 * The cuts in shared memory at one worker of a split run: its own and those of the others,
 * which come over `ports` (linkWorkers). They never pass the page. A page that was handed one
 * holds its memory until a collection, long after the last reference to it is gone, and shared
 * memory does not bring a collection nearer (V8 leaves it out of what it counts): every photo
 * of the run stood beside the next step. A worker's go when it ends, with the run.
 */
export function createCutExchange(ports) {
  const cuts = new Map(), // mi → its bytes
    waiting = new Map() // mi → { resolve, reject }[]
  let failure = null
  const arrived = (mi, data) => {
    cuts.set(mi, data)
    for (const { resolve } of waiting.get(mi) ?? []) resolve(data)
    waiting.delete(mi)
  }
  const send = (message) => {
    for (const port of ports) port.postMessage(message)
  }
  for (const port of ports) {
    port.onmessage = ({ data: { put, drop, data } }) => (put == null ? cuts.delete(drop) : arrived(put, data))
    // Which photo it was is not known: whoever waits, now or later, would wait for ever.
    port.onmessageerror = () => {
      failure = new Error('a photo from another compute worker could not be read')
      for (const list of waiting.values()) for (const { reject } of list) reject(failure)
      waiting.clear()
    }
  }
  return {
    /** This worker's cut of photo `mi`, for all of them. */
    put(mi, data) {
      arrived(mi, data)
      send({ put: mi, data })
    },
    /** The cut of a photo the broker says is there. It may still be on its way here. */
    async get(mi) {
      if (cuts.has(mi)) return cuts.get(mi)
      if (failure) throw failure
      return new Promise((resolve, reject) => waiting.set(mi, [...(waiting.get(mi) ?? []), { resolve, reject }]))
    },
    /** No worker reads it any more. Told by the one that put it, so it comes after the cut. */
    drop(mi) {
      cuts.delete(mi)
      send({ drop: mi })
    },
  }
}

/**
 * A worker's side. `decode(mi, m, mapPxPerCell, opts)` → the decoded photo or null (the
 * depth map's own colour stands in); `needs`: what is read of each photo (createNeeds; null:
 * all of it); `mapOf(mi, m, cut)`: the depth-map pixel → photo pixel function of a photo
 * another worker decoded (without it, `cut.map`); `alloc`: the array a cut is made in that
 * stays in memory (shared where other workers read it); `cuts`: how those reach the other
 * workers (createCutExchange; null: through the broker); `spill`: { write(mi, bytes) → a
 * handle, read(handle, mi) → bytes }, or null; `filesBytes`: what all the files of the run take,
 * about, for the error when there is no room for one.
 */
export function createPhotoClient({
  broker,
  decode,
  needs = null,
  mapOf = null,
  alloc,
  cuts = null,
  spill = null,
  filesBytes = 0,
  warn = () => {},
}) {
  const counts = { decoded: 0, again: 0, spilled: 0, spilledBytes: 0, spillReads: 0, fellBack: 0 }
  // Photos a sample missed in, decoded again whole for the group that starts over.
  const whole = new Map()
  const attach = (mi, m, value, data, ownBytes) => ({
    ...value,
    data,
    mi,
    ownBytes,
    map: mapOf ? mapOf(mi, m, value) : value.map,
  })
  async function decodeOnce(mi, m, per, opts, ticket) {
    const photo = await decode(mi, m, per, opts)
    if (!photo) {
      await broker.put(mi, null, 0)
      return null
    }
    counts.decoded++
    const layout = cutLayout(photo, needs ? needs.of(mi) : null, m)
    // (what is read of a photo is an estimate until here: past it, the memory may be full)
    const toFile = ticket.spill || (layout.bytes > ticket.bytes && !(await broker.fits(mi, layout.bytes)))
    // The browser refuses the memory for it: as for a photo that cannot be decoded for want
    // of memory (workers/ops/ortho.js), the caller makes room and tries once more, and then
    // the depth map's own colour stands in.
    const refused = async (err) => {
      if (!isBufferAllocationFailure(err)) throw err
      if (opts?.rethrowOutOfMemory) throw Object.assign(new Error(err.message), { outOfMemory: true })
      warn(`no memory for photo ${mi + 1} (${err.message}); using its depth-map colour`)
      counts.fellBack++
      await broker.put(mi, null, 0)
      return null
    }
    let cut
    try {
      cut = cutPhoto(photo, layout, toFile ? undefined : alloc)
    } catch (err) {
      return refused(err)
    }
    let { data, ...value } = { ...cut, scale: photo.scale ?? null, ...(mapOf ? {} : { map: photo.map ?? null }) }
    if (toFile) {
      try {
        if (!spill) throw new Error('there is no folder for it')
        value.file = await spill.write(mi, data)
        counts.spilled++
        counts.spilledBytes += data.byteLength
      } catch (err) {
        if (!(await broker.fits(mi, data.byteLength)))
          throw orthoStorageError(Math.max(filesBytes, data.byteLength), { cause: err })
        warn(`keeping a photo in memory, as its temporary file could not be written (${err?.message ?? err})`)
        if (alloc) {
          let kept
          try {
            kept = alloc(data.byteLength)
          } catch (refusal) {
            return refused(refusal)
          }
          kept.set(data)
          data = kept
        }
      }
    }
    if (value.file == null) {
      if (cuts) cuts.put(mi, data)
      else value.data = data
    }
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
          return await decodeOnce(mi, m, per, opts, ticket)
        } catch (err) {
          await broker.giveUp(mi)
          throw err
        }
      }
      const { value } = ticket
      if (!value) return null
      if (value.file == null) return attach(mi, m, value, cuts ? await cuts.get(mi) : value.data, 0)
      counts.spillReads++
      const data = await spill.read(value.file, mi)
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
    /** A group of blocks that read these photos is done. */
    used(list) {
      whole.clear()
      return broker.used(list)
    },
  }
}
