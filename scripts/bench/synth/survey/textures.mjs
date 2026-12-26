// Texture pages on shared memory, kept in square tiles: only the tiles under a triangle that
// can be seen are held, since the pages of a large model do not fit in memory together.

import { shared } from './bvh.mjs'

export const TILE_BITS = 8
export const TILE = 1 << TILE_BITS
const TILE_BYTES = TILE * TILE * 3

/**
 * The empty pages of a model: per page null when no wanted triangle uses it, else
 * {width, height, across, slots, data} with `slots[tile]` = the tile's place in `data`, −1
 * for a tile that is not held.
 * @param {{ page: Uint16Array, uv: Float32Array }} scene
 * @param {Uint8Array} wanted  1 per triangle that needs its texture
 * @param {({ width: number, height: number } | null)[]} sizes  per page
 */
export function layoutPages(scene, wanted, sizes) {
  const { page, uv } = scene
  const marks = sizes.map(() => null)
  for (let i = 0; i < page.length; i++) {
    if (!wanted[i]) continue
    const p = page[i]
    const { width, height } = sizes[p]
    const across = Math.ceil(width / TILE),
      down = Math.ceil(height / TILE)
    marks[p] ??= { across, mark: new Uint8Array(across * down) }
    const k = i * 6
    const s = [uv[k], uv[k + 2], uv[k + 4]],
      t = [uv[k + 1], uv[k + 3], uv[k + 5]]
    // One texel around the triangle's box, for the bilinear neighbours.
    const tile = (value, size) => Math.min(size - 1, Math.max(0, Math.floor(value))) >> TILE_BITS
    const x0 = tile(Math.min(...s) * width - 1.5, width),
      x1 = tile(Math.max(...s) * width + 1.5, width),
      y0 = tile((1 - Math.max(...t)) * height - 1.5, height),
      y1 = tile((1 - Math.min(...t)) * height + 1.5, height)
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) marks[p].mark[y * across + x] = 1
  }
  return marks.map((m, p) => {
    if (!m) return null
    const slots = shared(Int32Array, m.mark.length)
    let held = 0
    for (let i = 0; i < m.mark.length; i++) slots[i] = m.mark[i] ? held++ : -1
    return { ...sizes[p], across: m.across, slots, data: shared(Uint8Array, held * TILE_BYTES) }
  })
}

/** Fills a page's held tiles from its whole image (packed RGB). */
export function copyTiles(image, { width, height, across, slots, data }) {
  for (let tile = 0; tile < slots.length; tile++) {
    if (slots[tile] < 0) continue
    const x0 = (tile % across) * TILE,
      y0 = Math.floor(tile / across) * TILE
    const row = Math.min(TILE, width - x0) * 3
    for (let y = 0; y < TILE && y0 + y < height; y++) {
      const from = ((y0 + y) * width + x0) * 3
      data.set(image.subarray(from, from + row), slots[tile] * TILE_BYTES + y * TILE * 3)
    }
  }
}

/** Where texel (x, y) is in a page's `data`. */
export function texelAt({ across, slots }, x, y) {
  const slot = slots[(y >> TILE_BITS) * across + (x >> TILE_BITS)]
  if (slot < 0) throw new Error(`texel ${x}, ${y} is in a tile that was not loaded`)
  return slot * TILE_BYTES + (((y & (TILE - 1)) << TILE_BITS) + (x & (TILE - 1))) * 3
}
