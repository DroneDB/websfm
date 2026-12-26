// The laptop's lock: one run, repair or clean at a time. A file made only when it is not
// there, naming its owner; the owner touches it while it works. Plain Node, on any system.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** How often an owner touches its lock, and how long one that is not touched still counts. */
export const TOUCH_MS = 5000
const SILENT_MS = 5 * 60_000

function processLives(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM' // it lives, and is another user's
  }
}

const textOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)

/**
 * Who holds the lock: null when nobody does, else { id, pid, silentMs, stale, text }. Stale: its
 * owner has ended, or has not touched it for long (a number of an ended process is given to
 * another one, and a cut connection can leave its process behind).
 */
export function lockState(file) {
  const text = textOf(file)
  if (text === null) return null
  let owner = {}
  try {
    owner = JSON.parse(text)
  } catch {
    /* being written, or cut short: only its age counts */
  }
  const silentMs = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0)
  const { id = null, pid = null } = owner
  return { id, pid, silentMs, stale: silentMs > SILENT_MS || (pid !== null && !processLives(pid)), text }
}

// Moved away before it is deleted: when another process took the lock over in between, the
// file moved is that one's, and goes back.
function dropStale(file, stale) {
  const aside = `${file}.${process.pid}`
  try {
    renameSync(file, aside)
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }
  if (textOf(aside) === stale.text) rmSync(aside)
  else renameSync(aside, file)
}

/** Take the lock for `id`, or throw naming who has it. → { touch, release } */
export function takeLock(file, id) {
  mkdirSync(dirname(file), { recursive: true })
  const held = lockState(file)
  if (held?.stale) dropStale(file, held)
  const mine = JSON.stringify({ id, pid: process.pid, takenAtMs: Date.now() })
  try {
    writeFileSync(file, mine, { flag: 'wx' })
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
    throw new Error(`the laptop is in use by ${lockState(file)?.id ?? 'another run'}: wait for its end, or cancel it`, {
      cause: e,
    })
  }
  const own = () => textOf(file) === mine
  return {
    touch() {
      try {
        if (own()) utimesSync(file, new Date(), new Date())
      } catch {
        /* in use: the next touch follows */
      }
    },
    release() {
      if (own()) rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 })
    },
  }
}
