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
export function meterWasmMemory(W = globalThis.WebAssembly) {
  const refs = new Set()
  let peak = 0
  const bytes = () => {
    let n = 0
    for (const ref of refs) {
      const memory = ref.deref()
      if (memory) n += memory.buffer.byteLength
      else refs.delete(ref)
    }
    return n
  }
  const add = (memory) => {
    for (const ref of refs) if (ref.deref() === memory) return
    refs.add(new WeakRef(memory))
    peak = Math.max(peak, bytes())
  }
  // A proxy, not a subclass: `instanceof WebAssembly.Memory` stays true of every memory.
  const { Memory } = W
  W.Memory = new Proxy(Memory, {
    construct(target, args) {
      const memory = Reflect.construct(target, args)
      add(memory)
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
    /** The most the memories took since the last call, in bytes. */
    takePeak() {
      const now = bytes()
      const most = Math.max(peak, now)
      peak = now
      return most
    },
  }
}
