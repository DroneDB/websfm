// Web Locks as the browser grants them, for the tests that stub `navigator`: requests of one
// name in their order, `shared` ones together, `ifAvailable` refused while it is taken.
export function fakeLocks() {
  const names = new Map() // name → { held: Set, queue: [] }
  const grant = (name) => {
    const { held, queue } = names.get(name)
    while (queue.length) {
      const [{ mode, start }] = queue
      if (held.size && !(mode === 'shared' && [...held].every((h) => h.mode === 'shared'))) return
      queue.shift()
      start()
    }
  }
  return {
    request(name, ...rest) {
      const work = rest.pop()
      const { mode = 'exclusive', ifAvailable = false, signal } = rest[0] ?? {}
      if (!names.has(name)) names.set(name, { held: new Set(), queue: [] })
      const { held, queue } = names.get(name)
      return new Promise((resolve, reject) => {
        const entry = { mode }
        entry.start = async () => {
          held.add(entry)
          try {
            resolve(await work({ name, mode }))
          } catch (err) {
            reject(err)
          } finally {
            held.delete(entry)
            grant(name)
          }
        }
        signal?.addEventListener('abort', () => {
          if (held.has(entry)) return
          queue.splice(queue.indexOf(entry), 1)
          reject(signal.reason)
        })
        queue.push(entry)
        grant(name)
        if (ifAvailable && !held.has(entry)) {
          queue.splice(queue.indexOf(entry), 1)
          resolve(work(null))
        }
      })
    },
  }
}
