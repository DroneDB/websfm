// A sink of the download queue (downloads.js) for a file that goes somewhere else once it
// is whole. Its bytes wait in memory, one file per download in flight. A download cut
// short is not kept: it starts over at the next run.

/**
 * @param {number} size bytes of the file
 * @param {(blob: Blob) => Promise<void>} deliver takes the whole file
 */
export function deliverSink(size, deliver) {
  return {
    size: async () => 0,
    async open() {
      const parts = []
      return {
        write: async (bytes) => {
          parts.push(bytes.slice())
        },
        close: async () => {
          const file = new Blob(parts)
          if (file.size === size) await deliver(file)
        },
        abort: async () => {},
      }
    },
  }
}
