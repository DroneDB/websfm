// An orthophoto run as the app makes it, in one Node process: the store's run
// (productRuns.js) over a pool of workers that are the real ops (workers/ops/ortho.js),
// each with its own state, and messages that are copied and arrive later and in order, as
// a browser's do. Over photos of random pixels behind a real lens, so that a sample one
// pixel off changes the ortho.

import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers'
import { fromArrayBuffer } from 'geotiff'
import { makeOrthoOps } from '../../workers/ops/ortho.js'

// ── The scene ──────────────────────────────────────────────────────────────────

const W = 210,
  H = 106, // the DEM's cells, a metre each; the ortho has ten to a cell: 6 blocks of 1,024²
  UP = 100,
  PHOTO = [900, 700],
  HALF = 0.5 // depth-map pixels per photo pixel
const random = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647

/** `curved`: a projected CRS whose curvature is restored, so that no affine is exact. */
export function makeScene({ curved = true } = {}) {
  const [w, h] = PHOTO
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
  const K = { fx: 1000, fy: 1000, cx: w / 2 - 4.5, cy: h / 2 + 3.5 }
  const cameras = new Map(),
    images = [],
    maps = []
  for (let k = 0; k < 10; k++) {
    const uuid = `photo-${k}`
    const at = [-84 + (k % 5) * 42 + rnd() * 3, (k < 5 ? 24 : -24) + rnd() * 3, UP]
    const R = [
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, -1],
    ]
    const t = [-at[0], at[1], at[2]]
    // A readout of 30 ms at 12 m/s: up to 1.8 photo pixels.
    cameras.set(uuid, { R, t, K, rs: { v: [12, 0.5, 0], h, tau: 0.03 } })
    images.push({ id: uuid, uuid, name: `${uuid}.jpg`, url: `photo:${k}`, meta: { width: w, height: h } })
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
      files: { depth: new Blob([depth]), cost: new Blob([cost]), rgb: new Blob([rgb]) },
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
 *  at full size, as the blocks read them (the survey reads them coarse); `ms(k)`: how long
 *  photo k takes. */
export const photoDecoder = (log, ms) => async (url, maxDim) => {
  const k = Number(url.split(':')[1]),
    [natW, natH] = PHOTO
  const scale = Math.min(1, maxDim / Math.max(natW, natH))
  const w = Math.round(natW * scale),
    h = Math.round(natH * scale)
  const held = [new Uint8Array(0.6 * natW * natH), new Uint8Array(4 * natW * natH), new Uint8Array(4 * w * h)]
  await new Promise((resolve) => setTimeout(resolve, ms(k)))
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
  if (v === null || typeof v !== 'object' || v instanceof Blob) return v
  if (ArrayBuffer.isView(v)) return isShared(v) ? v : v.slice()
  if (Array.isArray(v)) {
    const out = new Array(v.length)
    v.forEach((x, i) => (out[i] = posted(x)))
    return out
  }
  if (v instanceof Map) return new Map([...v].map(([k, x]) => [k, posted(x)]))
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, posted(x)]))
}
const later = (fn) => setImmediate(fn)

/**
 * `writeMs`: how long the writer takes for a block; `decodeMs(k)`: a worker for photo k.
 * → { call(worker, op, args, onEvent), decodes, waiting (per worker, the most of its blocks
 *     that were sent and not yet written), reserved (the run's projected peaks), shares (per
 *     share of the colour: its worker), labelled (per share: the blocks it got labels of) }
 */
export function createPool({ writeMs = 0, decodeMs = (k) => (k * 7) % 5 } = {}) {
  const ops = new Map()
  const pool = { decodes: [], waiting: new Map(), reserved: [], shares: [], labelled: [] }
  const open = new Map() // worker → its blocks not written
  const workerAt = (k) => {
    if (!ops.has(k)) ops.set(k, makeOrthoOps({ rasterize: photoDecoder(pool.decodes, decodeMs) }))
    return ops.get(k)
  }
  const count = (k, d) => {
    open.set(k, (open.get(k) ?? 0) + d)
    pool.waiting.set(k, Math.max(pool.waiting.get(k) ?? 0, open.get(k)))
  }
  pool.call = (k, op, args, onEvent) => {
    const message = [posted(args)]
    const emit = (ev, evArgs) => {
      const copy = posted(evArgs)
      if (ev === 'block') count(k, 1)
      later(() => {
        if (ev === 'reserve') pool.reserved.push(copy[0].bytes)
        else onEvent?.(ev, copy)
      })
    }
    return new Promise((resolve, reject) => {
      later(async () => {
        if (op === 'orthoCogAdd' && writeMs) await new Promise((r) => setTimeout(r, writeMs))
        if (op === 'orthoReply' && args[1].written) count(k, -1)
        if (op === 'orthoShare') {
          pool.shares.push(k)
          pool.labelled.push(Object.keys(args[3].mosaic?.labels ?? {}).length)
        }
        try {
          const { result } = await workerAt(k)[op](message.pop(), { emit })
          const copy = posted(result)
          later(() => resolve(copy))
        } catch (err) {
          later(() => reject(err))
        }
      })
    })
  }
  return pool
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
    orthoCogAdd: (block, hooks) => op('orthoCogAdd')([block], hooks),
    orthoFinish: op('orthoFinish'),
    releaseIdleWorkers: () => true,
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
