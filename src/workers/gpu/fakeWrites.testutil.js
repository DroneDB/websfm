// What becomes of a write of the CPU on the fake devices of these tests. As in Dawn on Vulkan, it
// goes straight into a buffer that no unfinished work uses, where the GPU shares the computer's
// memory (`shared`): it is in no submit then, and no driver can leave it out. Any other write is
// work of the GPU, and here always a submit of its own: Chrome hands each write of 64 KiB and more
// over by itself, before what the page submits after it.
export function fakeWrites({ shared, submit }) {
  const inUse = new Set()
  return {
    write(buffer, work) {
      if (shared && !inUse.has(buffer)) work()
      else submit(work)
    },
    /** Unfinished work uses these. */
    use: (buffers) => buffers.forEach((b) => inUse.add(b)),
    /** The GPU has done all it was given. */
    idle: () => inUse.clear(),
  }
}
