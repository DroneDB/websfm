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
 * `attempt(root, { at, free })` for every file that a step writes, each time over a new copy
 * of `before` whose storage is full from that file on, until `free()` is called; with `once`,
 * that file alone fails. It fails when it is opened, written or closed, in turn. Ends with the
 * attempt whose files are all accepted. → how many files failed in turn
 */
export async function atEveryRefusedWrite(before, attempt, { once = false } = {}) {
  for (let k = 0; ; k++) {
    const root = before.copy()
    const failsAt = ['write', 'open', 'close'][k % 3]
    let files = 0
    let refused = null
    let free = false
    root.disk.refuse = (name, at) => {
      if (at === 'open') files++
      if (free || files <= k || (refused ? once : at !== failsAt)) return
      refused ??= name
      throw new DOMException('The storage is full', 'QuotaExceededError')
    }
    const at = () => `file ${k + 1}, ${refused ?? 'none refused'}`
    await attempt(root, { at, free: () => (free = true) })
    if (!refused) return k
  }
}
