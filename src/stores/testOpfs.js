// An in-memory File System Access backend for store tests: the handles utils/opfs
// uses, with files that are real File snapshots. Every write gets a later write time.
// `onChange(root)` is called after each file that is written or removed: what the storage
// holds then is all that a tab leaves that dies at that moment (`copy()`, at once).
let clock = 1_000_000

const notFound = (name) => Object.assign(new Error(`${name} not found`), { name: 'NotFoundError' })

async function bytesOf(chunk) {
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer())
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice()
  return new Uint8Array(chunk).slice()
}

function fileHandle(parent, name, changed, data = new Blob([])) {
  let lastModified = ++clock
  const handle = {
    kind: 'file',
    name,
    parent,
    async getFile() {
      return new File([data], handle.name, { lastModified })
    },
    async createWritable({ keepExistingData = false } = {}) {
      const parts = keepExistingData ? [data] : []
      return {
        seek: async () => {},
        write: async (chunk) => parts.push(await bytesOf(chunk)),
        close: async () => {
          data = new Blob(parts)
          lastModified = ++clock
          changed()
        },
        abort: async () => {},
      }
    },
    copy: (dir, ...rest) => fileHandle(dir, handle.name, ...rest, data),
    async move(dir, newName) {
      handle.parent.children.delete(handle.name)
      handle.parent = dir
      handle.name = newName
      dir.children.set(newName, handle)
      changed()
    },
  }
  return handle
}

export function memoryDirectory(name = '', { onChange = null, changed = null } = {}) {
  changed ??= () => onChange?.(dir)
  const children = new Map()
  const child = (n, kind, create, make) => {
    const found = children.get(n)
    if (found?.kind === kind) return found
    if (found || !create) throw notFound(n)
    const made = make()
    children.set(n, made)
    return made
  }
  const dir = {
    kind: 'directory',
    name,
    children,
    getDirectoryHandle: async (n, { create = false } = {}) =>
      child(n, 'directory', create, () => memoryDirectory(n, { changed })),
    getFileHandle: async (n, { create = false } = {}) => child(n, 'file', create, () => fileHandle(dir, n, changed)),
    async removeEntry(n) {
      if (!children.delete(n)) throw notFound(n)
      changed()
    },
    // A directory like this one, whatever is written to this one later. Its changes are its own.
    copy(_parent = null, itsChanged = () => {}) {
      const twin = memoryDirectory(name, { changed: itsChanged })
      for (const [n, handle] of children) twin.children.set(n, handle.copy(twin, itsChanged))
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
