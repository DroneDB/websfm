// What the WebAssembly memories of one worker take (the compute worker installs it before
// any module loads). The browser gives no figure to use instead: Chrome's
// measureUserAgentSpecificMemory answers after a collection 10–20 s later, so a step gets
// one late sample or none, and it leaves out every memory that is not shared (Chrome 159),
// which is where the solvers, the detectors and the big arrays are; `performance.memory`
// is the page's own heap and a worker has none.
//
// Memories come from the modules' instances (they export theirs) and from
// `new WebAssembly.Memory` (core/bigArray.js, the threaded modules). A memory never
// shrinks, so its size when a job ends is its peak; one that is dropped goes with the
// next collection, so the sum is also taken whenever a memory is added.
//
// The meter must not keep what it counts: making or reading a WeakRef holds its memory until
// the job that did it ends, whatever is collected meanwhile, and a worker that is idle after
// that job collects nothing. Fusion drops its cell index before it makes the finished slab's
// memory; the sum taken there kept all 8 indexes (134 MB each) to the end of the run. So a
// memory that cannot grow (every big array) is counted by its size alone until it is
// collected. Only one that can grow is read again: the modules', which live with the worker.
export function meterWasmMemory(W = globalThis.WebAssembly) {
  const counted = new WeakSet()
  const growing = new Set() // WeakRefs
  let fixedBytes = 0,
    peak = 0
  const collected = new FinalizationRegistry((n) => (fixedBytes -= n))
  const bytes = () => {
    let n = fixedBytes
    for (const ref of growing) {
      const memory = ref.deref()
      if (memory) n += memory.buffer.byteLength
      else growing.delete(ref)
    }
    return n
  }
  const add = (memory, { initial, maximum } = {}) => {
    if (counted.has(memory)) return
    counted.add(memory)
    if (maximum !== undefined && maximum === initial) {
      const n = memory.buffer.byteLength
      fixedBytes += n
      collected.register(memory, n)
    } else growing.add(new WeakRef(memory))
    peak = Math.max(peak, bytes())
  }
  // A proxy, not a subclass: `instanceof WebAssembly.Memory` stays true of every memory.
  const { Memory } = W
  W.Memory = new Proxy(Memory, {
    construct(target, args) {
      const memory = Reflect.construct(target, args)
      add(memory, args[0])
      return memory
    },
  })
  for (const name of ['instantiate', 'instantiateStreaming']) {
    const load = W[name]
    if (!load) continue
    W[name] = async (...args) => {
      const loaded = await load.apply(W, args)
      for (const x of Object.values((loaded.instance ?? loaded).exports)) if (x instanceof Memory) add(x)
      return loaded
    }
  }
  return {
    /** A memory of `size` bytes that was held beside these in a worker below this one, which
     *  is not seen from here: counted with the peak. */
    elsewhere(size) {
      peak = Math.max(peak, bytes() + size)
    },
    /** The most the memories took since the last call, in bytes. */
    takePeak() {
      const now = bytes()
      const most = Math.max(peak, now)
      peak = now
      return most
    },
  }
}
