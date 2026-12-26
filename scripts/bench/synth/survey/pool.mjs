// A small pool of workers. The work is cut into bands that do not depend on the number of
// workers, so the output does not either.

import { Worker } from 'node:worker_threads'

export function createPool(size, frame) {
  const workers = Array.from(
    { length: size },
    () => new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { frame } }),
  )
  let failed = null
  const call = (worker, kind, args) =>
    new Promise((resolve, reject) => {
      if (failed) return reject(failed)
      const done = (message) => {
        worker.off('error', crashed)
        if (message.error) reject((failed = new Error(message.error)))
        else resolve(message.result)
      }
      const crashed = (error) => {
        worker.off('message', done)
        reject((failed = error))
      }
      worker.once('message', done)
      worker.once('error', crashed)
      worker.postMessage({ kind, args })
    })

  return {
    size,
    /** Runs the same job in every worker. */
    all: (kind, args) => Promise.all(workers.map((w) => call(w, kind, args))),
    /** Runs one job per item, each worker taking the next when it is free; results in order. */
    async map(kind, items) {
      const results = new Array(items.length)
      let next = 0
      await Promise.all(
        workers.map(async (worker) => {
          while (next < items.length) {
            const i = next++
            results[i] = await call(worker, kind, items[i])
          }
        }),
      )
      return results
    },
    close: () => Promise.all(workers.map((w) => w.terminate())),
  }
}

/** The rows [y0, y1) of `height` in bands of `size`. */
export const bands = (height, size) =>
  Array.from({ length: Math.ceil(height / size) }, (_, i) => [i * size, Math.min(height, (i + 1) * size)])
