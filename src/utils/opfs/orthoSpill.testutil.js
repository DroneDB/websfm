// The temporary files of an orthophoto (orthoSpill.js) in memory, on a disk that can be full.

/** `free`: the bytes that fit. */
export const fakeDisk = ({ free = Infinity } = {}) => ({ free, files: new Map(), written: 0 })
/** utils/opfs/orthoSpill.js over `disk()`. */
export const diskFiles = (disk) => ({
  orthoSpillFolder: () => ({ name: 'run', remove: async () => disk().files.clear() }),
  orthoSpill: () => ({
    async write(mi, bytes) {
      const d = disk()
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (bytes.byteLength > d.free) throw new Error('QuotaExceededError')
      d.free -= bytes.byteLength
      d.files.set(mi, bytes.slice())
      d.written++
      return mi
    },
    read: async (mi) => disk().files.get(mi).slice(),
  }),
})
