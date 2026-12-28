// Two ways in which a step ends without a word, over the in-memory storage (testOpfs.js):
// the tab dies, or the storage is full. Each is tried at every single point of the step.
import { flushPersistence } from '../utils/persistence.js'

/** Every state of the storage during `work` and the writes it leaves behind, one a change:
 *  what a tab leaves that dies there. */
export async function statesDuring(root, work) {
  const states = []
  root.disk.onChange = (dir) => states.push(dir.copy())
  await work()
  await flushPersistence()
  root.disk.onChange = null
  return states
}

/**
 * `attempt(root, { at, free })` for every write that a step makes, each time over a new copy
 * of `before` whose storage is full from that write on, until `free()` is called; with
 * `once`, that write alone fails. Ends with the attempt whose writes are all accepted.
 * → how many writes failed in turn
 */
export async function atEveryRefusedWrite(before, attempt, { once = false } = {}) {
  for (let k = 0; ; k++) {
    const root = before.copy()
    let writes = 0
    let refused = null
    let free = false
    root.disk.refuse = (name) => {
      if (free || writes++ < k || (once && refused)) return
      refused ??= name
      throw new DOMException('The storage is full', 'QuotaExceededError')
    }
    const at = () => `write ${k + 1}, ${refused ?? 'none refused'}`
    await attempt(root, { at, free: () => (free = true) })
    if (!refused) return k
  }
}
