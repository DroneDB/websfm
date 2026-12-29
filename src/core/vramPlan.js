// What a GPU step holds in GPU memory and in its largest buffer, worked out before it
// starts, and what it does when that does not fit: smaller tiles, then fewer items in
// flight, then the CPU. One rule (planVram) for every step, with the need of each below
// it; and what a lost device does to the limit. Pure.

const past = (bytes, limit) => limit > 0 && bytes > limit

// The limit that `need` passes first, { over, needBytes, limitBytes }, or null. A limit that
// is 0 or unknown is none.
function overOf(need, { vramBytes, bufferBytes, bindingBytes }) {
  const over = (name, needBytes, limitBytes) => past(needBytes, limitBytes) && { over: name, needBytes, limitBytes }
  return (
    over('buffer', need.bufferBytes, bufferBytes) ||
    over('binding', need.bindingBytes ?? 0, bindingBytes) ||
    over('vram', need.bytes, vramBytes) ||
    null
  )
}

/**
 * The first of a step's ways to run that fits `limits`: each tile of `tiles` with the
 * first of `items`, then each further number of `items` with the last tile. Both lists go
 * from the way the step runs by default to the one that needs least.
 * @param {object} a
 * @param {(tile, items) => {bytes, bufferBytes, bindingBytes?}} a.need  GPU memory in all,
 *   the largest buffer, and the largest buffer a shader is bound to
 * @param {{vramBytes?, bufferBytes?, bindingBytes?}} [a.limits]
 * @returns {{gpu: boolean, tile, items, bytes, bufferBytes, over: null|'buffer'|'binding'|'vram',
 *   short: null|{over, needBytes, limitBytes}}}
 *   `gpu` false: nothing fits, the step runs on the CPU, and `over` says which limit even the
 *   last way passes; `short`: which limit the default way passes, and what it needs of it
 */
export function planVram({ tiles = [0], items = [1], need, limits = {} }) {
  const ways = [...tiles.map((tile) => [tile, items[0]]), ...items.slice(1).map((n) => [tiles.at(-1), n])]
  let way,
    short = null
  for (const [tile, n] of ways) {
    const needed = need(tile, n)
    const past = overOf(needed, limits)
    way = { tile, items: n, ...needed, over: past?.over ?? null }
    if (!past) break
    short ??= past
  }
  return { gpu: !way.over, ...way, short }
}

/** A loss of the device this soon after another is not one that lower limits answer. */
export const LOSS_WINDOW_MS = 120_000

/**
 * What a run of matching or depth maps does after a lost device → { vramBytes, next }.
 * `vramBytes`: half of the limit it had. Where the computer's is not known, half of what it
 * surely has: what the run planned, or the size at which the measurement ended with room left
 * (`atLeastBytes`), if that is more. `next`:
 *  - 'device': it goes on on a new device, within that;
 *  - 'wait': another loss (`lastLossAt`) is less than LOSS_WINDOW_MS old: it goes on on the
 *    processor until the browser gives a GPU again, and there within that;
 *  - 'processor': it had come back to the GPU like that (`returned`): it stays on the processor
 *    to its end, and `vramBytes` is null.
 */
export function afterLoss({ limitBytes, plannedBytes, atLeastBytes = null, lastLossAt = null, returned = false, now }) {
  if (returned) return { vramBytes: null, next: 'processor' }
  const had = limitBytes > 0 ? limitBytes : Math.max(plannedBytes, atLeastBytes ?? 0)
  const soon = lastLossAt != null && now - lastLossAt < LOSS_WINDOW_MS
  return { vramBytes: Math.max(1, Math.floor(had / 2)), next: soon ? 'wait' : 'device' }
}

/** The limit of a step that only goes on on a new device (afterLoss), or null. */
export function limitAfterLoss(loss) {
  const { vramBytes, next } = afterLoss(loss)
  return next === 'device' ? vramBytes : null
}

// ── Uploads of every step (workers/gpu/upload.js) ───────────────────────────

// The most that one submit uploads.
export const GPU_UPLOAD_CHUNK_BYTES = 4 * 2 ** 20
// The room of its number before it, a multiple of what every GPU wants a copy to start at.
export const UPLOAD_HEAD_BYTES = 512
// The uploads whose marks a device keeps, 4 B each. A mark is read by the first work that reads
// its upload, so it must outlast what is uploaded until then: at 4 MiB an upload, 32 GiB.
export const UPLOAD_MARKS = 2 ** 13
/** What a device that got an upload holds for them: the marks, and the stage of one submit. */
export const UPLOAD_DEVICE_BYTES = 4 * UPLOAD_MARKS + UPLOAD_HEAD_BYTES + GPU_UPLOAD_CHUNK_BYTES

// ── Depth maps (workers/gpu/depthMapGpu.js depthMapOnDevice) ────────────────

// Tile sides tried below a run's own, in working pixels.
const DEPTH_TILE_SIDES = [3072, 2048, 1536, 1024, 768, 512]
// The sources a kernel call takes at most.
const DEPTH_MAX_SOURCES = 16
// The bands whose marks a call keeps (depthMapGpu.js), 4 B each and again for the readback: at
// 30 ms a band, eight minutes of work.
export const DEPTH_BAND_MARKS = 2 ** 14

const longest = (sizes) => sizes.reduce((m, { width, height }) => Math.max(m, width, height), 0)

/**
 * What one kernel call holds over `pixels` of the reference, with `sources` layers of
 * `layerPixels` each. A pixel of the reference: the seed, the state, the cost, their readback
 * and its texel (45 B), 4 B for the view prior (`acmh`), 12 B for normals to start from
 * (`normals`) and 16 B for the planar prior (`prior`); a pixel of a layer: a source's texel
 * and mask (2 B) and, in the geometric pass (`geom`), its depth (4 B). Beside them, the marks
 * of the bands and what the uploads take.
 */
export function depthCallBytes({ pixels, layerPixels, sources, acmh, normals, prior, geom }) {
  const n = Math.min(DEPTH_MAX_SOURCES, Math.max(1, sources))
  const depths = geom ? 4 * layerPixels * n : 0
  const largest = Math.max(16 * pixels, depths)
  return {
    bytes:
      pixels * (45 + (acmh ? 4 : 0) + (normals ? 12 : 0) + (prior ? 16 : 0)) +
      layerPixels * n * 2 +
      depths +
      8 * DEPTH_BAND_MARKS +
      UPLOAD_DEVICE_BYTES,
    bufferBytes: largest,
    bindingBytes: largest,
  }
}

/**
 * The largest kernel call of a run over maps of `sizes` ({ width, height } each), whole or
 * one tile at a time (`tilePx` > 0 and a photo of the run larger than a tile with its
 * overlap). The sources lie in layers of one size, as wide as the widest and as high as the
 * highest of them, so upright photos beside wide ones take a square each. In tiles the
 * layers are crops, whose size depends on the poses and the depth range: counted here as the
 * box of the tile seen turned by 45°, or whole (`wholeLayers`), which is the most they are.
 * The planar prior and the geometric pass both start from normals.
 */
export function depthCallVram({ sizes, tilePx = 0, tileOverlap = 0, prior, geom, wholeLayers = false, ...call }) {
  const crop = tilePx > 0 ? tilePx + 2 * tileOverlap : Infinity
  const tiled = longest(sizes) > crop
  let pixels = 0,
    turned = 0,
    layerWidth = 0,
    layerHeight = 0
  for (const { width, height } of sizes) {
    const w = Math.min(width, crop),
      h = Math.min(height, crop)
    pixels = Math.max(pixels, w * h)
    turned = Math.max(turned, (w + h) ** 2 / 2)
    layerWidth = Math.max(layerWidth, width)
    layerHeight = Math.max(layerHeight, height)
  }
  const layerPixels = Math.min(layerWidth * layerHeight, tiled && !wholeLayers ? turned : Infinity)
  return depthCallBytes({ ...call, pixels, layerPixels, prior, geom, normals: prior || geom })
}

/**
 * The tile a depth run takes: its own (`tilePx`, 0: whole maps) where its largest call
 * fits `limits`, else the largest smaller one that does (planVram). A tile whose crops turn
 * out larger than counted is cut smaller where it runs (dense/depthMap.js), so that `bytes`
 * and `bufferBytes`, the most that a call holds, stay within the limits; `fitted`: whether the
 * GPU memory may do that to a tile of this run. `holds(tile)`: whether the pass in such tiles
 * fits the memory budget (dense/depthPreflight.js): a map in tiles is put together in planes
 * of its own, so a tile almost as large as the map needs more in all, and a smaller one less.
 */
export function planDepthVram({ limits = {}, tilePx = 0, holds = () => true, ...map }) {
  const side = longest(map.sizes)
  const smaller = DEPTH_TILE_SIDES.filter((t) => (!tilePx || t < tilePx) && t + 2 * (map.tileOverlap ?? 0) < side)
  const planOf = (tiles) =>
    planVram({ tiles: [tilePx, ...tiles], limits, need: (tile) => depthCallVram({ ...map, tilePx: tile }) })
  let plan = planOf(smaller)
  if (plan.gpu && plan.tile !== tilePx && !holds(plan.tile)) plan = planOf(smaller.filter(holds))
  if (!plan.gpu) return { ...plan, fitted: false }
  const most = depthCallVram({ ...map, tilePx: plan.tile, wholeLayers: true })
  const within = (bytes, ...caps) => Math.min(bytes, ...caps.map((cap) => cap || Infinity))
  const bufferBytes = within(most.bufferBytes, limits.bufferBytes, limits.bindingBytes)
  return {
    ...plan,
    bytes: within(most.bytes, limits.vramBytes),
    bufferBytes,
    bindingBytes: bufferBytes,
    fitted: past(most.bytes, limits.vramBytes),
  }
}

/** The code of the error of work that the GPU left out (it was no loss of the device;
 *  workers/gpu/workQueue.js). It ends a pair or a depth map there when it comes twice. */
export const GPU_LEFT_OUT = 'gpu-left-out'

// ── Matching (workers/gpu/matchGpu.js) ──────────────────────────────────────

// Descriptors keep at least this much of the budget, however much the working buffers take.
export const MATCH_MIN_CACHE_BYTES = 16 * 2 ** 20
// Upper bound on multiply-adds per dispatch. A pair is split into row-block chunks
// so no single dispatch approaches the OS GPU watchdog (Windows TDR ≈ 2 s): 2³³
// MAC is ~9 GMAC — one 8.4k×8.4k×128 pair — i.e. ~0.1 s at a modest 200 GFLOP/s.
export const MATCH_MAC_PER_DISPATCH = 2 ** 33

/**
 * The descriptor cache a matching run takes: `cacheBytes`, or one buffer where that is less,
 * if it fits beside the kernel's working buffers, else half of it and so on down to
 * MATCH_MIN_CACHE_BYTES (planVram; the kernel already cuts a pair into dispatches that fit a
 * binding). `keypoints` is the most that one image of the run has.
 */
export function planMatchVram({ keypoints, dim, packed, cacheBytes, limits }) {
  const k = Math.max(0, keypoints)
  const side = k * dim * (packed ? 1 : 4) // one image's descriptors
  const record = 16 * k // one top-2 record a keypoint
  const blocks = Math.max(1, Math.min(Math.ceil(k / 64), Math.floor(MATCH_MAC_PER_DISPATCH / (64 * k * dim || 1))))
  const partials = Math.max(record, Math.min(blocks * record, limits?.bindingBytes || Infinity))
  const least = MATCH_MIN_CACHE_BYTES
  const caches = [Math.max(least, Math.min(cacheBytes, limits?.bufferBytes || Infinity))]
  while (caches.at(-1) > least) caches.push(Math.max(least, Math.floor(caches.at(-1) / 2)))
  return planVram({
    items: caches,
    limits,
    need: (_, cache) => ({
      // Row and column results, the column partials, one pair's readback, and the uploads.
      bytes: Math.max(cache, 2 * (side + 4 * k)) + 2 * record + partials + 2 * record + UPLOAD_DEVICE_BYTES,
      bufferBytes: Math.max(side, record),
      bindingBytes: Math.max(side, record),
    }),
  })
}

// ── Texture (workers/gpu/textureDepthGpu.js) ────────────────────────────────

/**
 * How many workers may hold a copy of the mesh on the GPU for the z-buffers: at most
 * `copies`. A copy is the vertices and triangles (12 B each) with a z-buffer of
 * `bufferSide`² (colour, depth and readback, 4 B each) and what the uploads take. The z-buffer's size is part of the
 * result, so there is no smaller tile to take.
 */
export function planTextureVram({ vertices, faces, bufferSide, copies, limits }) {
  const grid = bufferSide * bufferSide
  const largest = Math.max(12 * vertices, 12 * faces, 4 * grid)
  return planVram({
    items: Array.from({ length: Math.max(1, copies) }, (_, i) => Math.max(1, copies) - i),
    limits: { vramBytes: limits?.vramBytes, bufferBytes: limits?.bufferBytes },
    need: (_, n) => ({
      bytes: n * (12 * vertices + 12 * faces + 12 * grid + UPLOAD_DEVICE_BYTES),
      bufferBytes: largest,
    }),
  })
}
