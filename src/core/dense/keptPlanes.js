// The byte planes of many photos kept for a whole pass (a photo's grey plane, its mask and
// what is derived from them), packed into a few large blocks of memory.
//
// Chrome draws every ArrayBuffer of a tab from 16 GiB of addresses, and does not give back
// those of buffers up to about 1 MB when they are freed: they stay with buffers of that size.
// Thousands of photos in buffers of their own therefore took half of the pool for the rest of
// the tab's life, and the depth filter, whose planes are larger, failed with a few GB in use.
// A block is a WebAssembly memory (core/bigArray.js localArray), outside that pool, and is
// freed whole.
import { localArray } from '../bigArray.js'
import { isBufferAllocationFailure } from '../bufferLimit.js'

// A block's addresses are reserved whole, and used as they are written.
const BLOCK_BYTES = 2 ** 30

const roomOf = new WeakMap() // a kept plane → (n) → n bytes of its photo's room, or null

/** `n` zeroed bytes for a plane derived from `plane`: in the room of its photo where it is
 *  kept and has it, else an array of its own. */
export function planeBeside(plane, n) {
  const take = roomOf.get(plane)
  const out = take?.(n)
  if (!out) return new Uint8Array(n)
  roomOf.set(out, take)
  return out
}

/**
 * Room for photos up to `limit` bytes in all.
 * → { keep(planes, bytes) }: the Uint8Array `planes` of one photo copied into `bytes` of room,
 * in their order (a null stays null), what is left of it for planeBeside; null where the
 * browser gives no more memory. Freed with the last plane that is held.
 */
export function createPlaneRoom(limit, { blockBytes = BLOCK_BYTES } = {}) {
  let block = null,
    used = 0,
    left = limit
  return {
    keep(planes, bytes) {
      if (!block || used + bytes > block.length) {
        try {
          block = localArray(Uint8Array, Math.max(bytes, Math.min(blockBytes, left)))
        } catch (err) {
          if (!isBufferAllocationFailure(err)) throw err
          return null
        }
        used = 0
      }
      const room = block.subarray(used, used + bytes)
      used += bytes
      left -= bytes
      let at = 0
      const take = (n) => {
        if (at + n > room.length) return null
        at += n
        return room.subarray(at - n, at)
      }
      return planes.map((plane) => {
        if (!plane) return null
        const kept = take(plane.length)
        kept.set(plane)
        roomOf.set(kept, take)
        return kept
      })
    },
  }
}
