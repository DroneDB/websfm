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
// The memory for the photos is one set of chunks of one size (orthoWindow.js CHUNK_BYTES),
// which the broker hands out by number: a photo that is done gives its chunks back, and the
// next photo is written into them. So what was ever made is the most that was held at once,
// whenever a collection comes: no reference that some worker still has to a photo that is done
// keeps memory of its own (shared memory brings no collection nearer, as V8 leaves it out of
// what it counts, and an idle worker has none). A chunk is written again only after the last
// group that reads its photo said so, and a worker says so after its last read.
//
// One broker serves the run: in the worker for a run of one worker, on the page for a
// split one (stores/reconstruction/productRuns.js). Each worker has a client and a store of
// the chunks (createChunkStore). The page has their numbers alone. Pure.

import { isBufferAllocationFailure } from '../bufferLimit.js'
import { chunksFor, chunkViews, cutLayout, cutPhoto } from './orthoCrops.js'
import { orthoStorageError } from './orthoMemory.js'
import { CHUNK_BYTES } from './orthoWindow.js'

/**
 * `uses`: per photo (map index), how many groups of blocks read it (a Map); `limitBytes`:
 * the memory for the photos; `expected(mi)`: what a photo's cut takes, before it is made.
 * `ask(mi)` → a promise of { own: true, spill } (the caller decodes and then calls `put` or
 * `giveUp`; `spill`: its cut goes to a file), or { value } (what `put` was given; null for a
 * photo that cannot be decoded; its `chunks` are where its cut is, unless it has a `file`).
 * A chunk is { id, from }: the worker that made it, null for one the caller is to make.
 * `ask(mi, by)`: `by` names the asker in `state()`, whose times are of the clock `now`.
 */
export function createPhotoBroker({ uses, limitBytes = Infinity, expected = () => 0, now = () => performance.now() }) {
  const left = new Map(uses)
  const entries = new Map() // mi → { value, room, fresh, ready, waiting, by, since }
  const most = Math.floor(limitBytes / CHUNK_BYTES)
  // `count`: the chunks taken, by photos that have theirs or expect them.
  let count = 0,
    peak = 0,
    asked = 0,
    numbers = 0
  const free = [], // chunks whose photo is done
    unmade = [] // numbers whose memory was refused
  const take = (e, n) => {
    count += n - e.room
    e.room = n
    peak = Math.max(peak, count)
  }
  // The photo's chunks go back; those it was to make were not made.
  const letGo = (e) => {
    for (const c of e.chunks) (e.fresh.has(c.id) ? unmade : free).push(c)
    e.chunks = []
    e.fresh.clear()
    take(e, 0)
  }
  const drop = (mi) => {
    const e = entries.get(mi)
    if (!e?.ready) return
    entries.delete(mi)
    letGo(e)
  }
  // The photo is the asker's to decode; its expected size is taken at once, so that several
  // decodes under way do not all count on the same room.
  const own = (e, mi, by) => {
    e.by = by
    e.since = now()
    const n = chunksFor(expected(mi))
    const spill = count + n > most
    take(e, spill ? 0 : n)
    return { own: true, spill }
  }
  return {
    ask(mi, by = null) {
      const e = entries.get(mi)
      asked++
      if (!e) {
        const fresh = { value: null, room: 0, chunks: [], fresh: new Set(), ready: false, waiting: [], by, since: 0 }
        entries.set(mi, fresh)
        return Promise.resolve(own(fresh, mi, by))
      }
      if (e.ready) return Promise.resolve({ value: e.value })
      return new Promise((resolve) => e.waiting.push({ resolve, by }))
    },
    /** Its decoder knows what the photo takes: → the chunks for it, or null: they do not fit. */
    place(mi, bytes) {
      const e = entries.get(mi)
      const n = chunksFor(bytes)
      if (count - e.room + n > most) {
        take(e, 0)
        return null
      }
      take(e, n)
      const places = Array.from({ length: n }, () => free.pop() ?? { id: unmade.pop()?.id ?? numbers++, from: null })
      e.fresh = new Set(places.filter((c) => c.from == null).map((c) => c.id))
      e.chunks = places.map(({ id, from }) => ({ id, from: from ?? e.by ?? 0 }))
      return places
    },
    /** The photo is ready: `value` goes to everyone who asks. `placed`: it is in its chunks. */
    put(mi, value, placed = false) {
      const e = entries.get(mi)
      if (placed) e.fresh.clear()
      else letGo(e)
      e.value = placed ? { ...value, chunks: e.chunks } : value
      e.ready = true
      for (const { resolve } of e.waiting.splice(0)) resolve({ value: e.value })
    },
    /** The decode failed for now (no memory): the next that waits, or asks, tries it. */
    giveUp(mi) {
      const e = entries.get(mi)
      letGo(e)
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
    held: () => count * CHUNK_BYTES,
    peakBytes: () => peak * CHUNK_BYTES,
    /** The memory of all the chunks that were ever made: never more than peakBytes(). */
    madeBytes: () => (numbers - unmade.length) * CHUNK_BYTES,
    /** For a run that stands still (orthoWatch.js): how often a photo was asked for, those
     *  being decoded, those that are there, and the memory they take. */
    state() {
      const all = [...entries]
      return {
        asked,
        decoding: all.filter(([, e]) => !e.ready).map(([photo, e]) => ({ photo, worker: e.by, ms: now() - e.since })),
        ready: all.filter(([, e]) => e.ready).map(([photo]) => photo),
        bytes: count * CHUNK_BYTES,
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
 * The chunks at one worker: those it made and those the others made, which come over `ports`
 * (linkWorkers) and never pass the page: it would hold them until a collection, long after the
 * run. `alloc`: the memory they are made in (shared where there are ports).
 * `waits(mi, from, work)`: runs `work()`, a wait for a chunk of photo `mi` from worker `from`.
 */
export function createChunkStore({
  ports = [],
  alloc = (n) => new Uint8Array(n),
  waits = (_mi, _from, work) => work(),
} = {}) {
  const chunks = new Map(), // number → its bytes
    waiting = new Map() // number → { resolve, reject }[]
  let failure = null
  const arrived = ({ ids, memory }) => {
    chunkViews(memory).forEach((chunk, k) => {
      chunks.set(ids[k], chunk)
      for (const { resolve } of waiting.get(ids[k]) ?? []) resolve()
      waiting.delete(ids[k])
    })
  }
  const fail = (err) => {
    failure = err
    for (const list of waiting.values()) for (const { reject } of list) reject(err)
    waiting.clear()
  }
  for (const port of ports) {
    port.onmessage = ({ data }) => arrived(data)
    // Which chunks they were is not known: whoever waits, now or later, would wait for ever.
    port.onmessageerror = () => fail(new Error('memory from another compute worker could not be read'))
  }
  const there = (id) =>
    new Promise((resolve, reject) => {
      if (failure) reject(failure)
      else waiting.set(id, [...(waiting.get(id) ?? []), { resolve, reject }])
    })
  return {
    /** The memory of `places` (the broker's) for photo `mi`: made where it is new, and waited
     *  for where it is still on its way here. */
    async take(places, mi) {
      const ids = places.filter((c) => c.from == null).map((c) => c.id)
      if (ids.length) {
        const made = { ids, memory: alloc(ids.length * CHUNK_BYTES) }
        arrived(made)
        for (const port of ports) port.postMessage(made)
      }
      for (const { id, from } of places) if (!chunks.has(id)) await waits(mi, from, () => there(id))
      return places.map(({ id }) => chunks.get(id))
    },
    /** The run is over for this worker. */
    close() {
      for (const port of ports) port.close()
      chunks.clear()
      fail(new Error('the photos of this worker were let go'))
    },
  }
}

/**
 * A worker's side. `decode(mi, m, mapPxPerCell, opts)` → the decoded photo or null (the
 * depth map's own colour stands in); `needs`: what is read of each photo (createNeeds; null:
 * all of it); `mapOf(mi, m, cut)`: the depth-map pixel → photo pixel function of a photo
 * another worker decoded (without it, `cut.map`); `store`: this worker's chunks
 * (createChunkStore); `spill`: { write(mi, bytes) → a
 * handle, read(handle, mi) → bytes }, or null; `filesBytes`: what all the files of the run take,
 * about, for the error when there is no room for one.
 */
export function createPhotoClient({
  broker,
  decode,
  needs = null,
  mapOf = null,
  store = createChunkStore(),
  spill = null,
  filesBytes = 0,
  warn = () => {},
}) {
  const counts = { decoded: 0, again: 0, spilled: 0, spilledBytes: 0, spillReads: 0, fellBack: 0 }
  // Photos a sample missed in, decoded again whole for the group that starts over.
  const whole = new Map()
  const attach = (mi, m, value, chunks, ownBytes) => ({
    ...value,
    chunks,
    last: -1, // the chunk sampled last (orthoWindow.js sampleCut), and its memory
    lastChunk: null,
    mi,
    ownBytes,
    map: mapOf ? mapOf(mi, m, value) : value.map,
  })
  async function decodeOnce(mi, m, per, opts, ticket) {
    const photo = await decode(mi, m, per, opts)
    if (!photo) {
      await broker.put(mi, null)
      return null
    }
    counts.decoded++
    const layout = cutLayout(photo, needs ? needs.of(mi) : null, m)
    // The browser refuses the memory for it: as for a photo that cannot be decoded for want
    // of memory (workers/ops/ortho.js), the caller makes room and tries once more, and then
    // the depth map's own colour stands in.
    const refused = async (err) => {
      if (!isBufferAllocationFailure(err)) throw err
      if (opts?.rethrowOutOfMemory) throw Object.assign(new Error(err.message), { outOfMemory: true })
      warn(`no memory for photo ${mi + 1} (${err.message}); using its depth-map colour`)
      counts.fellBack++
      await broker.put(mi, null)
      return null
    }
    // (what is read of a photo is an estimate until here: past it, the memory may be full)
    const places = ticket.spill ? null : await broker.place(mi, layout.bytes)
    let cut, data
    try {
      if (!places) data = new Uint8Array(layout.bytes)
      cut = cutPhoto(photo, layout, places ? await store.take(places, mi) : chunkViews(data))
    } catch (err) {
      return refused(err)
    }
    let { chunks, ...value } = { ...cut, scale: photo.scale ?? null, ...(mapOf ? {} : { map: photo.map ?? null }) }
    if (!places) {
      try {
        if (!spill) throw new Error('there is no folder for it')
        value.file = await spill.write(mi, data)
        counts.spilled++
        counts.spilledBytes += data.byteLength
      } catch (err) {
        const kept = await broker.place(mi, data.byteLength)
        if (!kept) throw orthoStorageError(Math.max(filesBytes, data.byteLength), { cause: err })
        warn(`keeping a photo in memory, as its temporary file could not be written (${err?.message ?? err})`)
        try {
          const memory = await store.take(kept, mi)
          chunks.forEach((chunk, k) => memory[k].set(chunk))
          chunks = memory
        } catch (refusal) {
          return refused(refusal)
        }
      }
    }
    const inFile = value.file != null
    await broker.put(mi, value, !inFile)
    return attach(mi, m, value, chunks, inFile ? data.byteLength : 0)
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
      if (value.file == null) return attach(mi, m, value, await store.take(value.chunks, mi), 0)
      counts.spillReads++
      const data = await spill.read(value.file, mi)
      return attach(mi, m, value, chunkViews(data), data.byteLength)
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
