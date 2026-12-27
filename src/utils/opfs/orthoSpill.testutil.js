// The temporary files of an orthophoto (orthoSpill.js) in memory, on a disk that can be full.

const timers = { wait: () => new Promise((resolve) => setTimeout(resolve, 1)) }
/** `free`: the bytes that fit; `schedule`: when a read or a write is done (its `wait(what)`). */
export const fakeDisk = ({ free = Infinity, schedule = timers } = {}) => ({
  free,
  schedule,
  files: new Map(),
  written: 0,
})
/** utils/opfs/orthoSpill.js over `disk()`. */
export const diskFiles = (disk) => ({
  orthoSpillFolder: () => ({ name: 'run', close: async () => {}, remove: async () => disk().files.clear() }),
  orthoSpill: () => ({
    async write(mi, bytes) {
      const d = disk()
      await d.schedule.wait('write a photo')
      if (bytes.byteLength > d.free) throw new Error('QuotaExceededError')
      d.free -= bytes.byteLength
      d.files.set(mi, bytes.slice())
      d.written++
      return mi
    },
    async read(mi) {
      await disk().schedule.wait('read a photo')
      return disk().files.get(mi).slice()
    },
  }),
})
