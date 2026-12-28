// The browser's own file system in memory, with the rule that matters to who removes files:
// what is open cannot be removed.
const failed = (name) => Object.assign(new Error(name), { name })
/** `made(name)`: told each new entry. */
export function fakeDir(made = () => {}) {
  const entries = new Map()
  const inUse = (e) => e.open > 0 || [...(e.entries?.values() ?? [])].some(inUse)
  const get = (name, create, make) => {
    if (!entries.has(name)) {
      if (!create) throw failed('NotFoundError')
      entries.set(name, make())
      made(name)
    }
    return entries.get(name)
  }
  return {
    entries,
    async *keys() {
      yield* [...entries.keys()]
    },
    getDirectoryHandle: async (name, { create } = {}) => get(name, create, () => fakeDir(made)),
    getFileHandle: async (name, { create } = {}) => get(name, create, fakeFile),
    async removeEntry(name) {
      if (!entries.has(name)) throw failed('NotFoundError')
      if (inUse(entries.get(name))) throw failed('NoModificationAllowedError')
      entries.delete(name)
    },
  }
}
function fakeFile() {
  const file = { open: 0, bytes: new Uint8Array(0) }
  const put = (u8, at) => {
    const grown = new Uint8Array(Math.max(file.bytes.length, at + u8.length))
    grown.set(file.bytes)
    grown.set(u8, at)
    file.bytes = grown
  }
  const opened = (handle) => {
    file.open++
    const close = async () => void file.open--
    return { ...handle, close, abort: close }
  }
  Object.assign(file, {
    createSyncAccessHandle: async () =>
      opened({
        write: (u8, { at }) => put(u8, at),
        read: (out, { at }) => out.set(file.bytes.subarray(at, at + out.length)),
        getSize: () => file.bytes.length,
        truncate: (n) => (file.bytes = file.bytes.slice(0, n)),
        flush: () => {},
      }),
    // (bytes, or a file of them, as a writable takes either)
    createWritable: async () =>
      opened({
        write: async (data) =>
          put(data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data, file.bytes.length),
      }),
    getFile: async () => new Blob([file.bytes]),
  })
  return file
}
