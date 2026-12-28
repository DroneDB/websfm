// An in-memory File System Access backend for store tests: the handles utils/opfs
// uses, with files that are real File snapshots. Every write gets a later write time.
let clock = 1_000_000

const notFound = (name) => Object.assign(new Error(`${name} not found`), { name: 'NotFoundError' })

// A File over a stored file: it cannot be read once that is removed, nor can a slice of it.
class StoredFile extends File {
  #handle
  constructor(parts, handle, lastModified) {
    super(parts, handle.name, { lastModified })
    this.#handle = handle
  }
  #check() {
    if (this.#handle.removed) throw new DOMException('A requested file could not be found', 'NotFoundError')
  }
  async arrayBuffer() {
    this.#check()
    return super.arrayBuffer()
  }
  async text() {
    this.#check()
    return super.text()
  }
  stream() {
    this.#check()
    return super.stream()
  }
  slice(...range) {
    return new StoredFile([super.slice(...range)], this.#handle, this.lastModified)
  }
}
const markRemoved = (handle) => {
  handle.removed = true
  for (const child of handle.children?.values() ?? []) markRemoved(child)
}

async function bytesOf(chunk) {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer())
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice()
  return new Uint8Array(chunk).slice()
}

// `disk`, the same for every handle of a tree: `root`, `onChange`, `onRemove`, `refuse`.
function fileHandle(parent, name, disk, data = new Blob([])) {
  let lastModified = ++clock
  const handle = {
    kind: 'file',
    name,
    parent,
    removed: false,
    async getFile() {
      return new StoredFile([data], handle, lastModified)
    },
    async createWritable({ keepExistingData = false } = {}) {
      disk.refuse?.(handle.name, 'open')
      const parts = keepExistingData ? [data] : []
      return {
        seek: async () => {},
        write: async (chunk) => {
          disk.refuse?.(handle.name, 'write')
          parts.push(await bytesOf(chunk))
        },
        close: async () => {
          disk.refuse?.(handle.name, 'close')
          data = new Blob(parts)
          lastModified = ++clock
          disk.onChange?.(disk.root)
        },
        abort: async () => {},
      }
    },
    copy: (dir, itsDisk) => fileHandle(dir, handle.name, itsDisk, data),
  }
  if (disk.moves !== false)
    handle.move = async (dir, newName) => {
      handle.parent.children.delete(handle.name)
      handle.parent = dir
      handle.name = newName
      dir.children.set(newName, handle)
      disk.onChange?.(disk.root)
    }
  return handle
}

/**
 * An empty directory. `disk`, which can be changed later (`dir.disk`): `onChange(root)` is
 * called after each file that is created, written, moved or removed: what the storage holds
 * then is all that a tab leaves that dies at that moment (`copy()`, at once). `refuse(name, at)`
 * is called when a file is opened for writing ('open'), at each 'write' and at its 'close': each
 * fails with what it throws. `onRemove()` is called after a file or a folder is removed.
 * `moves: false`: its files cannot be moved, as in a browser without FileSystemHandle.move.
 */
export const memoryDirectory = (name = '', disk = {}) => directory(name, { onChange: null, refuse: null, ...disk })

function directory(name, disk) {
  const children = new Map()
  const child = (n, kind, create, make) => {
    const found = children.get(n)
    if (found?.kind === kind) return found
    if (found || !create) throw notFound(n)
    const made = make()
    children.set(n, made)
    if (kind === 'file') disk.onChange?.(disk.root)
    return made
  }
  const dir = {
    kind: 'directory',
    name,
    disk,
    children,
    getDirectoryHandle: async (n, { create = false } = {}) => child(n, 'directory', create, () => directory(n, disk)),
    getFileHandle: async (n, { create = false } = {}) => child(n, 'file', create, () => fileHandle(dir, n, disk)),
    async removeEntry(n) {
      if (!children.has(n)) throw notFound(n)
      markRemoved(children.get(n))
      children.delete(n)
      disk.onRemove?.()
      disk.onChange?.(disk.root)
    },
    // A directory like this one, whatever is written to this one later, on a disk of its own.
    copy(_parent = null, itsDisk = { onChange: null, refuse: null, moves: disk.moves }) {
      const twin = directory(name, itsDisk)
      for (const [n, handle] of children) twin.children.set(n, handle.copy(twin, itsDisk))
      return twin
    },
    async *keys() {
      yield* [...children.keys()]
    },
    async *entries() {
      yield* [...children]
    },
    [Symbol.asyncIterator]: () => dir.entries(),
  }
  disk.root ??= dir
  return dir
}

/** A `navigator` whose private storage is `root`. */
export const storageNavigator = (root) => ({
  storage: {
    getDirectory: async () => root,
    estimate: async () => ({ quota: 1e12, usage: 0 }),
    persist: async () => true,
    persisted: async () => true,
  },
})

/** Every file below `dir` as { relPath: text }. */
export async function treeOf(dir, prefix = '') {
  const out = {}
  for await (const [name, handle] of dir.entries()) {
    const relPath = prefix ? `${prefix}/${name}` : name
    if (handle.kind === 'directory') Object.assign(out, await treeOf(handle, relPath))
    else out[relPath] = await (await handle.getFile()).text()
  }
  return out
}
