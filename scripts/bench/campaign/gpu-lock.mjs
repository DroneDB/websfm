// The GPU clock lock of a campaign: `sudo -n nvidia-smi -lgc` and `-rgc`, the only two
// commands that run as root. A marker file, written before the lock, names the process that
// holds it, so a campaign can release the lock that a killed one left behind.

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const MARKER = join(homedir(), '.cache', 'websfm-bench', 'gpu-clock.lock.json')

const sudoNvidiaSmi = (args) => {
  const r = spawnSync('sudo', ['-n', 'nvidia-smi', ...args], { encoding: 'utf8' })
  return { ok: r.status === 0, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}`.trim() }
}

/** What tells one process from a later one with the same id: its start time and the boot. */
export function processIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return `${boot}:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`
  } catch {
    return null
  }
}

/**
 * @param {object} [o]
 * @param {string} [o.marker]
 * @param {(args: string[]) => { ok: boolean, output: string }} [o.nvidiaSmi]
 * @param {(pid: number) => string | null} [o.identity]
 */
export function createClockLock({
  marker = MARKER,
  nvidiaSmi = sudoNvidiaSmi,
  identity = processIdentity,
  log = console.log,
} = {}) {
  let held = false
  let closed = false

  const read = () => {
    try {
      return JSON.parse(readFileSync(marker, 'utf8'))
    } catch (e) {
      // A marker cut short still says that a lock may be there.
      return e.code === 'ENOENT' ? null : {}
    }
  }
  const resetClock = () => {
    let last
    for (let attempt = 0; attempt < 3; attempt++) {
      last = nvidiaSmi(['-rgc'])
      if (last.ok) {
        rmSync(marker, { force: true })
        return true
      }
    }
    log(`GPU CLOCK STILL LOCKED, release it with "sudo nvidia-smi -rgc": ${last.output}`)
    return false
  }
  const refuseIfHeld = (m) => {
    if (m?.pid && identity(m.pid) === m.identity)
      throw new Error(`another campaign (process ${m.pid}) holds the GPU clock: ${marker}`)
  }

  return {
    /** Release a lock that a campaign left when it was killed. */
    repair() {
      const m = read()
      if (!m || held) return false
      refuseIfHeld(m)
      log('releasing the GPU clock lock that an earlier campaign left')
      if (!resetClock()) throw new Error('the GPU clock lock of an earlier campaign cannot be released')
      return true
    },
    lock(mhz) {
      if (closed) throw new Error('the GPU clock lock is closed')
      if (held) return
      this.repair()
      mkdirSync(dirname(marker), { recursive: true })
      writeFileSync(marker, JSON.stringify({ pid: process.pid, identity: identity(process.pid), mhz }) + '\n', {
        flag: 'wx',
      })
      held = true
      const r = nvidiaSmi(['-lgc', `${mhz},${mhz}`])
      if (!r.ok) {
        this.release()
        throw new Error(`the GPU clock cannot be locked: ${r.output}`)
      }
      log(`GPU clock locked at ${mhz} MHz`)
    },
    release() {
      if (!held) return
      if (resetClock()) {
        held = false
        log('GPU clock released')
      }
    },
    /** Release, and refuse every later lock: the campaign is ending. */
    close() {
      this.release()
      closed = true
    },
  }
}

/** The signals that end a campaign and can be caught. */
export const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']

/** Release the clock on every way out of this process; a signal then goes to `onSignal`. */
export function releaseAtEnd(lock, onSignal) {
  process.on('exit', () => lock.close())
  process.on('uncaughtException', (e) => {
    lock.close()
    console.error(e)
    process.exit(1)
  })
  for (const signal of END_SIGNALS)
    process.on(signal, () => {
      lock.close()
      onSignal(signal)
    })
}
