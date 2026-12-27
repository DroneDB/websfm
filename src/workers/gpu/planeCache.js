// The GPU copies of the planes that a run's maps share: a photo is the reference of its own
// map and a source of others, and every pyramid level and pass reads it again. Kept within
// `limit` bytes, the least recently used destroyed first, never one the current call has
// taken. A plane is known by its array, which the cache does not keep alive.

export function createPlaneCache() {
  let limit = 0,
    bytes = 0,
    call = 0,
    device = null,
    byKey = new WeakMap()
  const used = new Set() // entries { resource, bytes, call }, the least recently used first
  const drop = (e) => {
    used.delete(e)
    bytes -= e.bytes
    e.resource.destroy()
    e.resource = null
  }
  const clear = () => {
    for (const e of used) drop(e)
    byKey = new WeakMap()
  }
  return {
    // Empty, and hold up to `max` bytes from here on (0: nothing).
    start(max) {
      clear()
      limit = max
    },
    // A new kernel call on `dev`: what the call takes from now on stays until the next.
    newCall(dev) {
      if (dev !== device) clear()
      device = dev
      call++
    },
    // The resource of `key`, of `size` bytes, made by `make` when it is not held; null when
    // it cannot be held, and the caller uploads it for this call alone.
    get(key, size, make) {
      let e = byKey.get(key)
      if (e?.resource && e.bytes === size) {
        e.call = call
        used.delete(e)
        used.add(e)
        return e.resource
      }
      for (const old of used) {
        if (bytes + size <= limit) break
        if (old.call !== call) drop(old)
      }
      if (bytes + size > limit) return null
      e = { resource: make(), bytes: size, call }
      byKey.set(key, e)
      used.add(e)
      bytes += size
      return e.resource
    },
    get bytes() {
      return bytes
    },
  }
}
