// Releases the GPU clock when the campaign that locked it is gone without having done so: a
// SIGKILL, or the kernel that ran out of memory, leaves a process no time for it.
//
//   node gpu-watchdog.mjs <marker file>
//
// It ends when the lock is released. The campaign starts it (gpu-lock.mjs) outside its own
// control group, which such a kill ends as a whole.

import { createClockLock, END_SIGNALS } from './gpu-lock.mjs'

const POLL_MS = 500
const RETRY_MS = 5000
const TRIES = 100

// Asked to end with the session or the control group: the campaign ends too, and then its
// lock is this process's work.
for (const signal of END_SIGNALS) process.on(signal, () => {})

const lock = createClockLock({ marker: process.argv[2], watch: () => {} })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
console.log('watching the GPU clock lock')
for (let tries = 0; tries < TRIES;) {
  const state = lock.holder()
  if (state === 'none') break
  if (state === 'alive') await sleep(POLL_MS)
  else {
    try {
      lock.repair()
    } catch (e) {
      console.error(e.message)
      tries++
      await sleep(RETRY_MS)
    }
  }
}
