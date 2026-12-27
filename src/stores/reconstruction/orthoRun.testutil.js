// An orthophoto run as the app makes it, in one Node process: the store's run
// (productRuns.js) over a pool of workers that are the real ops (workers/ops/ortho.js),
// each with its own state, and messages that are copied and arrive later and in order, as
// a browser's do. Over photos of random pixels behind a real lens, so that a sample one
// pixel off changes the ortho.

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers'
import { fromArrayBuffer } from 'geotiff'
import { vi } from 'vitest'
import { makeOrthoOps } from '../../workers/ops/ortho.js'
import { CHUNK_BYTES } from '../../core/products/orthoWindow.js'
import { encodeCost, encodeDepth } from '../../core/dense/depthMapCodec.js'
import { createOrthoKernel } from '../../core/products/orthoKernel.js'
import { photoUrl } from '../../utils/photoSource.js'

// ── The scene ──────────────────────────────────────────────────────────────────

// (the DEM's cells are a metre each; the ortho has ten to a cell: 6 blocks of 1,024²)
const UP = 100,
  PHOTO = [900, 700],
  HALF = 0.5 // depth-map pixels per photo pixel
const random = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647

/** `curved`: a projected CRS whose curvature is restored, so that no affine is exact.
 *  `strip`: a strip of ten photos in the order of the blocks, each over two or three others
 *  at most, so that the first are done before the last are read; in three widths.
 *  `width`: the strip's, in DEM cells. */
export function makeScene({ curved = true, strip = false, width = 60 } = {}) {
  const [W, H] = strip ? [width, 530] : [210, 106]
  const h = PHOTO[1]
  const rnd = random(11)
  const data = new Float32Array(W * H),
    mask = new Uint8Array(W * H).fill(1)
  for (let r = 0; r < H; r++)
    for (let c = 0; c < W; c++) {
      data[r * W + c] = 0.004 * (c % 60) + (c > 90 && c < 110 && r > 40 && r < 60 ? 1.5 : 0)
      if (Math.abs(c - 30) < 4 && Math.abs(r - 20) < 3) mask[r * W + c] = 0
    }
  const frame = {
    kind: 'similarity',
    scale: 1,
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [0, 0, 0],
    ...(curved && { local: { e0: 0, n0: 0, k: 1, R: 1e5 } }),
    crs: 'EPSG:32632',
    unit: 'm',
  }
  const dem = { width: W, height: H, gsd: 1, originX: -W / 2, originY: H / 2, data, mask, frame, unit: 'm' }
  const cameras = new Map(),
    images = [],
    maps = []
  for (let k = 0; k < 10; k++) {
    const uuid = `photo-${k}`
    const w = strip ? [600, 900, 1400][k % 3] : PHOTO[0]
    const K = { fx: 1000, fy: 1000, cx: w / 2 - 4.5, cy: h / 2 + 3.5 }
    const [x, y] = strip ? [-1, 234 - k * 52] : [-84 + (k % 5) * 42, k < 5 ? 24 : -24]
    const at = [x + rnd() * 3, y + rnd() * 3, UP]
    const R = [
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, -1],
    ]
    const t = [-at[0], at[1], at[2]]
    // A readout of 30 ms at 12 m/s: up to 1.8 photo pixels.
    cameras.set(uuid, { R, t, K, rs: { v: [12, 0.5, 0], h, tau: 0.03 } })
    // The stored file, as the app keeps it behind a photo's URL; its name says what the
    // decoder below is to make of it.
    const url = photoUrl(new File([], `photo:${k}:${w}:${h}`))
    images.push({ id: uuid, uuid, name: `${uuid}.jpg`, url, meta: { width: w, height: h } })
    const mw = w * HALF,
      mh = h * HALF
    const depth = new Float32Array(mw * mh),
      cost = new Float32Array(mw * mh),
      rgb = new Uint8Array(3 * mw * mh)
    for (let i = 0; i < depth.length; i++) {
      depth[i] = rnd() < 0.05 ? 0 : UP * (1 + (rnd() - 0.5) * 0.01)
      cost[i] = rnd() * 0.8
      rgb[3 * i] = rgb[3 * i + 1] = rgb[3 * i + 2] = 60 + (i % 90)
    }
    maps.push({
      uuid,
      name: `${uuid}.jpg`,
      width: mw,
      height: mh,
      K: {
        fx: K.fx * HALF,
        fy: K.fy * HALF,
        cx: (K.cx + 0.5) * HALF - 0.5,
        cy: (K.cy + 0.5) * HALF - 0.5,
      },
      R,
      t,
      files: { depth: new Blob([encodeDepth(depth)]), cost: new Blob([encodeCost(cost)]), rgb: new Blob([rgb]) },
    })
  }
  // Points on the ground that every photo sees, for the rolling shutter's planes.
  const n = 60,
    uuids = [...cameras.keys()]
  const points = {
    length: n,
    pos: Float64Array.from({ length: 3 * n }, (_, i) => (i % 3 === 2 ? 0 : (i % 3 ? 5 : 9) * (((i * 7) % 11) - 5))),
    vstart: Uint32Array.from({ length: n + 1 }, (_, i) => i * uuids.length),
    vcam: Uint32Array.from({ length: n * uuids.length }, (_, i) => i % uuids.length),
    viewUuids: uuids,
  }
  const lens = { dist: { k1: -0.11, k2: 0.04, p1: 0.0012, p2: -0.0008 }, selfCal: { k1: 0.015, k2: -0.01 } }
  return { dem, frame, cameras, images, maps, points, lens }
}

/** The photo decoder of a worker: compute.worker.js rasterize, with what the browser holds
 *  beside the pixels meanwhile (the file, the bitmap, the canvas). `log`: the photos decoded
 *  at full size, as the blocks read them (the survey reads them coarse); `wait(k)`: until
 *  photo k is decoded. */
export const photoDecoder = (log, wait) => async (file, maxDim) => {
  const [k, natW, natH] = file.name.split(':').slice(1).map(Number)
  const scale = Math.min(1, maxDim / Math.max(natW, natH))
  const w = Math.round(natW * scale),
    h = Math.round(natH * scale)
  const held = [new Uint8Array(0.6 * natW * natH), new Uint8Array(4 * natW * natH), new Uint8Array(4 * w * h)]
  await wait(k)
  if (scale === 1) log.push(k)
  const data = new Uint8ClampedArray(4 * w * h),
    words = new Uint32Array(data.buffer)
  let x = 77 * k + 3
  for (let i = 0; i < words.length; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    words[i] = x ^ (x >>> 13) // (the low bits of such a generator repeat)
  }
  held.length = 0
  return { data, width: w, height: h, scale, scaleXY: [w / natW, h / natH], natW, natH }
}

// ── The pool ───────────────────────────────────────────────────────────────────

const isShared = (a) => typeof SharedArrayBuffer !== 'undefined' && a.buffer instanceof SharedArrayBuffer
/** A message's copy: shared memory and files are passed on, everything else is copied. */
export function posted(v) {
  if (typeof v === 'function') throw new Error('a function cannot be posted')
  if (v === null || typeof v !== 'object' || v instanceof Blob || v instanceof Port) return v
  if (ArrayBuffer.isView(v)) return isShared(v) ? v : v.slice()
  if (Array.isArray(v)) {
    const out = new Array(v.length)
    v.forEach((x, i) => (out[i] = posted(x)))
    return out
  }
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, posted(x)]))
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, posted(x)]))
}
// The bytes of the shared memory in a message: what its receiver then holds.
function sharedBytesIn(v) {
  if (ArrayBuffer.isView(v)) return isShared(v) ? v.byteLength : 0
  return v && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + sharedBytesIn(x), 0) : 0
}

/** A MessagePort whose messages arrive when `schedule` comes to them. */
class Port {
  static sent = new Set() // the shared buffers posted, of the pool that runs
  #handler = null
  #early = [] // (a port keeps what comes before it has a handler)
  constructor(channel, schedule) {
    Object.assign(this, { channel, schedule, peer: null })
  }
  postMessage(message) {
    const data = posted(message)
    Port.sent.add(data.memory.buffer)
    this.schedule.post(this.channel, () => this.peer.#receive(data))
  }
  #receive(data) {
    if (this.#handler) this.#handler({ data })
    else this.#early.push(data)
  }
  close() {}
  set onmessage(handler) {
    this.#handler = handler
    for (const data of this.#early.splice(0)) handler({ data })
  }
}
let channels = 0
const channelsOf = (schedule) =>
  class {
    constructor() {
      const name = `link ${channels++}`
      this.port1 = new Port(`${name} a`, schedule)
      this.port2 = new Port(`${name} b`, schedule)
      this.port1.peer = this.port2
      this.port2.peer = this.port1
    }
  }

const timers = {
  post: (_, fn) => setImmediate(fn),
  wait: (_, ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * The order of a run's messages, decodes, reads and writes, drawn from `seed`: one at a time
 * happens, any of those under way but for the messages of one sender to one receiver, which
 * arrive as they were sent. When nothing is under way and the run is not over, all of it
 * waits: `run` rejects then, with who waits for what (`waiting()`).
 */
export function randomSchedule(seed) {
  const rnd = random(seed * 7919) // (the first number of a small seed is always near 0)
  const queues = new Map() // channel → what happens there, in order
  let last = 0
  const post = (channel, fn) => queues.set(channel, [...(queues.get(channel) ?? []), fn])
  return {
    random: rnd,
    post,
    wait: (what) => new Promise((resolve) => post(`${what} ${last++}`, resolve)),
    async run(start, waiting) {
      let over = false
      const end = start().finally(() => (over = true))
      end.catch(() => {})
      while (!over) {
        // (what one event leads to is done, or under way itself, before the next)
        await new Promise((resolve) => setImmediate(resolve))
        if (over) break
        const channels = [...queues.keys()]
        if (!channels.length) throw new Error(`nothing happens any more: ${waiting()}`)
        const channel = channels[Math.floor(rnd() * channels.length)]
        const [fn, ...rest] = queues.get(channel)
        if (rest.length) queues.set(channel, rest)
        else queues.delete(channel)
        fn()
      }
      return end
    },
  }
}

/**
 * `writeMs`: how long the writer takes for a block; `decodeMs(k)`: a worker for photo k;
 * `schedule`: randomSchedule's instead; `replan(plan)`: the plan of a split run, to change;
 * `refuse(k)`: whether the browser has no memory for photo k this time; `kernel`: the
 * workers run the mosaic's per-cell work in WebAssembly, each in an instance of its own.
 * → { call(worker, op, args, onEvent), decodes, waiting (per worker, the most of its blocks
 *     that were sent and not yet written), reserved (the run's projected peaks), shares (per
 *     share of the colour: its worker), labelled (per share: the blocks it got labels of),
 *     photosAtPage (the bytes of photos in shared memory that the page was handed),
 *     photosPlaced (the bytes of the chunks the photos were given in all), photosMade() (the
 *     shared memory made for them), photosMixed (the photos written into chunks of more than
 *     one earlier photo, or of some and new ones), ended (each time the idle workers
 *     were ended: the jobs under way),
 *     kernelPasses (the label, colour and ring visits the workers' kernels took),
 *     busy() (what the jobs under way wait for) }
 */
export function createPool({
  writeMs = 0,
  decodeMs = (k) => (k * 7) % 5,
  schedule = timers,
  replan,
  refuse,
  kernel = false,
} = {}) {
  const ops = new Map()
  const pool = {
    decodes: [],
    waiting: new Map(),
    reserved: [],
    shares: [],
    labelled: [],
    photosAtPage: 0,
    photosPlaced: 0,
    photosMixed: 0,
    ended: [],
    kernelPasses: 0,
  }
  vi.stubGlobal('MessageChannel', channelsOf(schedule))
  Port.sent = new Set()
  pool.photosMade = () => [...Port.sent].reduce((n, b) => n + b.byteLength, 0)
  const writtenBy = new Map() // chunk → which placement of a photo had it last
  let placements = 0
  const placed = (chunks) => {
    pool.photosPlaced += chunks.length * CHUNK_BYTES
    const before = new Set(chunks.map((c) => writtenBy.get(c.id) ?? null))
    if (before.size > 1) pool.photosMixed++
    for (const c of chunks) writtenBy.set(c.id, placements)
    placements++
  }
  const jobs = new Map() // each job under way, by its message → the photos it asked for
  const open = new Map() // worker → its blocks not written
  const workerAt = (k) => {
    if (!ops.has(k))
      ops.set(
        k,
        makeOrthoOps({
          rasterize: photoDecoder(pool.decodes, async (p) => {
            await schedule.wait('decode', decodeMs(p))
            if (refuse?.(p)) throw new RangeError('Array buffer allocation failed')
          }),
          loadKernel: kernel ? () => counted(k) : null,
        }),
      )
    return ops.get(k)
  }
  // Worker k's kernel, noting the visits it takes.
  const counted = async (k) => {
    const own = await workerKernel(k)
    const count =
      (f) =>
      (...args) => {
        const taken = f(...args)
        if (taken) pool.kernelPasses++
        return taken
      }
    return { ...own, label: count(own.label), colour: count(own.colour), ring: count(own.ring) }
  }
  const count = (k, d) => {
    open.set(k, (open.get(k) ?? 0) + d)
    pool.waiting.set(k, Math.max(pool.waiting.get(k) ?? 0, open.get(k)))
  }
  pool.busy = () =>
    [...jobs.values()]
      .map(({ k, op, asks }) => {
        const photos = asks.size ? `, asked for photos ${[...asks.values()].join(' and ')}` : ''
        return `${op} on worker ${k}${photos}${op === 'orthoShare' ? `, ${open.get(k) ?? 0} blocks not written` : ''}`
      })
      .join('; ')
  pool.call = (k, op, args, onEvent) => {
    const message = [posted(args)]
    const job = { k, op, token: op === 'orthoShare' ? args[3].token : null, asks: new Map() }
    jobs.set(message, job)
    const emit = (ev, evArgs) => {
      const copy = posted(evArgs)
      if (ev === 'block') count(k, 1)
      if (ev === 'photo') pool.photosAtPage += sharedBytesIn(copy)
      if (ev === 'photo' && evArgs[0] === 'ask') job.asks.set(evArgs[2], evArgs[1])
      schedule.post(`from ${k}`, () => {
        if (ev === 'reserve') pool.reserved.push(copy[0].bytes)
        else onEvent?.(ev, copy)
      })
    }
    return new Promise((resolve, reject) => {
      const answer = (settle, value) =>
        schedule.post(`from ${k}`, () => {
          jobs.delete(message)
          settle(value)
        })
      schedule.post(`to ${k}`, async () => {
        if (op === 'orthoCogAdd' && writeMs) await schedule.wait('write', writeMs)
        if (op === 'orthoReply') {
          if (args[1].written) count(k, -1)
          // (the answer to where a photo goes: its chunks)
          if (Array.isArray(args[1].answer)) placed(args[1].answer)
          for (const j of jobs.values()) if (j.token === args[0]) j.asks.delete(args[1].ask)
        }
        if (op === 'orthoShare') {
          pool.shares.push(k)
          pool.labelled.push(Object.keys(args[3].mosaic?.labels ?? {}).length)
        }
        try {
          const { result } = await workerAt(k)[op](message.pop(), { emit })
          if (op === 'orthoPlan') replan?.(result.plan)
          answer(resolve, posted(result))
        } catch (err) {
          answer(reject, err)
        }
      })
    })
  }
  return pool
}

// A kernel per worker, as a browser's workers have: an instance of the module each, kept
// for the test file's life.
const kernels = new Map()
function workerKernel(k) {
  if (!kernels.has(k))
    kernels.set(
      k,
      (async () => {
        const bytes = await readFile(fileURLToPath(new URL('../../wasm/ortho/ortho_bg.wasm', import.meta.url)))
        const glue = await import(/* @vite-ignore */ `../../wasm/ortho/ortho.js?worker=${k}`)
        return createOrthoKernel(bytes, glue)
      })(),
    )
  return kernels.get(k)
}

/** The ortho's part of workers/computeClient.js over `pool()`. */
export function poolClient(pool) {
  const events =
    ({ onLog, onProgress, onBlock, onPhoto } = {}) =>
    (ev, args) =>
      ({ log: onLog, progress: onProgress, block: onBlock, photo: onPhoto })[ev]?.(...args)
  const op =
    (name) =>
    (args, hooks = {}) =>
      pool().call(hooks.worker ?? 0, name, args, events(hooks))
  return {
    POOL_SIZE: 8,
    generateOrtho: (input, hooks) => op('generateOrtho')([input], hooks),
    orthoPlan: (input, hooks) => op('orthoPlan')([input], hooks),
    orthoLabels: op('orthoLabels'),
    orthoShare: op('orthoShare'),
    orthoReply: (token, reply, worker) => op('orthoReply')([token, reply], { worker }),
    orthoOpenWork: (worker) => op('orthoOpenWork')([], { worker }),
    orthoCogAdd: (block, hooks) => op('orthoCogAdd')([block], hooks),
    orthoFinish: op('orthoFinish'),
    releaseIdleWorkers: () => true,
    endIdleWorkers: () => pool().ended.push(pool().busy()),
    endWorkersAfter: () => () => {},
    isAbort: (err) => err?.name === 'AbortError',
    cancelRun: () => {},
    throwIfCancelled: () => {},
  }
}

// ── The run ────────────────────────────────────────────────────────────────────

/** The store's side of `scene`. → { run(settings) → { record, digest, lines } } */
export function orthoRuns(createProductRuns, scene, overrides = {}) {
  const { dem, frame, cameras, images, maps, points, lens } = scene
  const lines = []
  let made = null
  const runs = createProductRuns({
    activeRegion: () => null,
    clouds: { value: [] },
    putRasterProduct: (r) => (made = { ...r, name: 'Orthophoto' }),
    dem: { value: dem },
    demSource: { value: null },
    depthMapInput: async () => ({ streamed: true, maps }),
    effectiveFrameSpec: async () => ({ source: 'georef', frameSpec: frame }),
    frameModelFor: { value: () => lens },
    frameStampOf: () => null,
    images: { value: images },
    imagesStore: { whenComputeReady: async () => {} },
    isPersisting: () => true,
    log: (text, level) => lines.push(`${level}: ${text}`),
    mainSparseCloud: { value: { id: 's', cameras, points } },
    meshCloud: { value: null },
    ortho: { value: null },
    orthoSurfaces: { value: [{ id: 'dem', available: true }] },
    projects: { currentProjectId: 'p' },
    reconStatus: { value: 'idle' },
    saveProductRecord: () => {},
    sparseCameras: { value: cameras },
    withPreviewUrl: (r) => r,
    ...overrides,
  })
  return {
    lines, // of the run under way
    // `pixels`: read the ortho back for its digest.
    async run({ memBudgetBytes = 8 * 2 ** 30, pixels = true, ...settings } = {}) {
      lines.length = 0
      made = null
      await runs.generateOrtho({
        surface: 'dem',
        crs: 'local',
        gsd: 0.1,
        depthTolRel: 0.03,
        maxCost: Infinity,
        fillRadius: 2,
        fillMethod: 'idw',
        memBudgetBytes,
        ramBudgetBytes: memBudgetBytes,
        ...settings,
      })
      return { record: made, digest: made && pixels ? await pixelDigest(made.cog) : null, lines: [...lines] }
    },
  }
}

/** The digest of a GeoTIFF's full-size pixels. */
export async function pixelDigest(cog) {
  const image = await (await fromArrayBuffer(await cog.arrayBuffer())).getImage(0)
  const cells = await image.readRasters({ interleave: true })
  return createHash('sha256').update(cells).digest('hex').slice(0, 16)
}
