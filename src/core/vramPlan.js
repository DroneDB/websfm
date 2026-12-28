// What a GPU step holds in GPU memory and in its largest buffer, worked out before it
// starts, and what it does when that does not fit: smaller tiles, then fewer items in
// flight, then the CPU. One rule (planVram) for every step, with the need of each below
// it; and what a lost device does to the limit. Pure.

const past = (bytes, limit) => limit > 0 && bytes > limit

// Which limit `need` passes first, or null. A limit that is 0 or unknown is none.
function overOf(need, { vramBytes, bufferBytes, bindingBytes }) {
  if (past(need.bufferBytes, bufferBytes)) return 'buffer'
  if (past(need.bindingBytes ?? 0, bindingBytes)) return 'binding'
  if (past(need.bytes, vramBytes)) return 'vram'
  return null
}

/**
 * The first of a step's ways to run that fits `limits`: each tile of `tiles` with the
 * first of `items`, then each further number of `items` with the last tile. Both lists go
 * from the way the step runs by default to the one that needs least.
 * @param {object} a
 * @param {(tile, items) => {bytes, bufferBytes, bindingBytes?}} a.need  GPU memory in all,
 *   the largest buffer, and the largest buffer a shader is bound to
 * @param {{vramBytes?, bufferBytes?, bindingBytes?}} [a.limits]
 * @returns {{gpu: boolean, tile, items, bytes, bufferBytes, over: null|'buffer'|'binding'|'vram'}}
 *   `gpu` false: nothing fits, the step runs on the CPU, and `over` says which limit even the
 *   last way passes
 */
export function planVram({ tiles = [0], items = [1], need, limits = {} }) {
  const ways = [...tiles.map((tile) => [tile, items[0]]), ...items.slice(1).map((n) => [tiles.at(-1), n])]
  let way
  for (const [tile, n] of ways) {
    const needed = need(tile, n)
    way = { tile, items: n, ...needed, over: overOf(needed, limits) }
    if (!way.over) break
  }
  return { gpu: !way.over, ...way }
}

/** A loss of the device this soon after another is not one that lower limits answer. */
export const LOSS_WINDOW_MS = 120_000

/**
 * The VRAM limit a step's run goes on with after a lost device: half of the one it had,
 * or of what it planned where the computer's limit is not known. Null when an earlier loss
 * (`lastLossAt`) is less than LOSS_WINDOW_MS old.
 */
export function limitAfterLoss({ limitBytes, plannedBytes, lastLossAt = null, now }) {
  if (lastLossAt != null && now - lastLossAt < LOSS_WINDOW_MS) return null
  return Math.max(1, Math.floor((limitBytes > 0 ? limitBytes : plannedBytes) / 2))
}

// ── Depth maps (workers/gpu/depthMapGpu.js depthMapOnDevice) ────────────────

// Tile sides tried below a run's own, in working pixels.
const DEPTH_TILE_SIDES = [3072, 2048, 1536, 1024, 768, 512]
// The sources a kernel call takes at most.
const DEPTH_MAX_SOURCES = 16

/**
 * One kernel call over a `width` × `height` map, or over one tile of it (`tilePx` > 0 and
 * the map larger than a tile with its overlap). A pixel of the call holds the seed, the
 * state, the cost, their readback and the reference's texel (45 B), 4 B for the view
 * prior (`acmh`) and 28 B for the planar prior (`prior`); a pixel of a source its texel
 * and mask (2 B) and, in the geometric pass (`geom`), its depth (4 B). A source's crop to
 * a tile is at most twice the tile's: the box of a tile seen turned by 45°.
 */
export function depthCallVram({ width, height, tilePx = 0, tileOverlap = 0, sources, acmh, prior, geom }) {
  const crop = tilePx > 0 ? tilePx + 2 * tileOverlap : Infinity
  const tiled = Math.max(width, height) > crop
  const pixels = tiled ? Math.min(width, crop) * Math.min(height, crop) : width * height
  const sourcePixels = tiled ? Math.min(width * height, 2 * pixels) : pixels
  const n = Math.min(DEPTH_MAX_SOURCES, Math.max(1, sources))
  const state = 16 * pixels
  const depths = geom ? 4 * sourcePixels * n : 0
  const largest = Math.max(state, depths)
  return {
    bytes: pixels * (45 + (acmh ? 4 : 0) + (prior ? 28 : 0)) + sourcePixels * n * 2 + depths,
    bufferBytes: largest,
    bindingBytes: largest,
  }
}

/** The tile a depth run takes: its own (`tilePx`, 0: whole maps) where one call of the
 *  largest map fits `limits`, else the largest smaller one that does (planVram). */
export function planDepthVram({ limits, tilePx = 0, ...map }) {
  const side = Math.max(map.width, map.height)
  const smaller = DEPTH_TILE_SIDES.filter((t) => (!tilePx || t < tilePx) && t + 2 * (map.tileOverlap ?? 0) < side)
  return planVram({ tiles: [tilePx, ...smaller], limits, need: (tile) => depthCallVram({ ...map, tilePx: tile }) })
}

// ── Matching (workers/gpu/matchGpu.js) ──────────────────────────────────────

/**
 * The descriptor cache a matching run takes: `cacheBytes` where it fits beside the
 * kernel's working buffers, else half of it and so on down to `minCacheBytes` (planVram;
 * the kernel already cuts a pair into dispatches that fit a binding). `keypoints` is the
 * most that one image of the run has, `macPerDispatch` the kernel's bound on one dispatch.
 */
export function planMatchVram({ keypoints, dim, packed, cacheBytes, minCacheBytes, macPerDispatch, limits }) {
  const k = Math.max(0, keypoints)
  const side = k * dim * (packed ? 1 : 4) // one image's descriptors
  const record = 16 * k // one top-2 record a keypoint
  const blocks = Math.max(1, Math.min(Math.ceil(k / 64), Math.floor(macPerDispatch / (64 * k * dim || 1))))
  const partials = Math.max(record, Math.min(blocks * record, limits?.bindingBytes || Infinity))
  const caches = [cacheBytes]
  while (caches.at(-1) > minCacheBytes) caches.push(Math.max(minCacheBytes, Math.floor(caches.at(-1) / 2)))
  return planVram({
    items: caches,
    limits,
    need: (_, cache) => ({
      // Row and column results, the column partials, and one pair's readback.
      bytes: Math.max(cache, 2 * (side + 4 * k)) + 2 * record + partials + 2 * record,
      bufferBytes: Math.max(side, record),
      bindingBytes: Math.max(side, record),
    }),
  })
}

// ── Texture (workers/gpu/textureDepthGpu.js) ────────────────────────────────

/**
 * How many workers may hold a copy of the mesh on the GPU for the z-buffers: at most
 * `copies`. A copy is the vertices and triangles (12 B each) with a z-buffer of
 * `bufferSide`² (colour, depth and readback, 4 B each). The z-buffer's size is part of the
 * result, so there is no smaller tile to take.
 */
export function planTextureVram({ vertices, faces, bufferSide, copies, limits }) {
  const grid = bufferSide * bufferSide
  const largest = Math.max(12 * vertices, 12 * faces, 4 * grid)
  return planVram({
    items: Array.from({ length: Math.max(1, copies) }, (_, i) => Math.max(1, copies) - i),
    limits: { vramBytes: limits?.vramBytes, bufferBytes: limits?.bufferBytes },
    need: (_, n) => ({ bytes: n * (12 * vertices + 12 * faces + 12 * grid), bufferBytes: largest }),
  })
}
