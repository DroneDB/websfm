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
 * `attempt({ refuse, at, free })` for every file that a step writes, whose storage calls
 * `refuse` (testOpfs.js): full from that file on, until `free()` is called; with `once`, that
 * file alone fails. It fails when it is opened, written or closed, in turn. Ends with the
 * attempt whose files are all accepted. → how many files failed in turn
 */
export async function atEveryRefusal(attempt, { once = false } = {}) {
  for (let k = 0; ; k++) {
    const failsAt = ['write', 'open', 'close'][k % 3]
    let files = 0
    let refused = null
    let free = false
    const refuse = (name, at) => {
      if (at === 'open') files++
      if (free || files <= k || (refused ? once : at !== failsAt)) return
      refused ??= name
      throw new DOMException('The storage is full', 'QuotaExceededError')
    }
    const at = () => `file ${k + 1}, ${refused ?? 'none refused'}`
    await attempt({ refuse, at, free: () => (free = true) })
    if (!refused) return k
  }
}

/** `attempt(root, { at, free })` as above, each time over a new copy of `before`. */
export const atEveryRefusedWrite = (before, attempt, options) =>
  atEveryRefusal(({ refuse, ...full }) => {
    const root = before.copy()
    root.disk.refuse = refuse
    return attempt(root, full)
  }, options)
