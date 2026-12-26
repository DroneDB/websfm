// The GPU clock lock of a campaign: `sudo -n nvidia-smi -lgc` and `-rgc`, the only two
// commands that run as root. A marker file, written before the lock, names the process that
// holds it: a watchdog process (gpu-watchdog.mjs) releases the lock when that process is gone,
// and so does the next campaign.

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

const WATCHDOG = join(dirname(fileURLToPath(import.meta.url)), 'gpu-watchdog.mjs')

/**
 * Start the watchdog of a lock. As a service of the user's systemd it is in no control group
 * of the campaign (a memory-capped scope is killed as a whole); without one it is a process
 * of its own session.
 */
export function startWatchdog(marker, { service = true } = {}) {
  const command = [process.execPath, WATCHDOG, marker]
  if (service) {
    const unit = `websfm-gpu-clock-${process.pid}-${Date.now()}`
    const r = spawnSync('systemd-run', ['--user', '--quiet', '--collect', '--unit', unit, ...command])
    if (r.status === 0) return
  }
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: 'ignore' })
  if (!child.pid) throw new Error('the watchdog of the GPU clock lock cannot be started')
  child.unref()
}

// Wait without giving way: a release happens on the way out of a process.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** How long one process may take to release the lock of a dead campaign. */
const REPAIR_MS = 30_000

/**
 * @param {object} [o]
 * @param {string} [o.marker]
 * @param {(marker: string) => void} [o.watch] starts the watchdog
 * @param {(args: string[]) => { ok: boolean, output: string }} [o.nvidiaSmi]
 * @param {(pid: number) => string | null} [o.identity]
 */
export function createClockLock({
  marker = MARKER,
  nvidiaSmi = sudoNvidiaSmi,
  identity = processIdentity,
  watch = startWatchdog,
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
  const alive = (m) => !!m?.pid && identity(m.pid) === m.identity
  const refuseIfHeld = (m) => {
    if (alive(m)) throw new Error(`another campaign (process ${m.pid}) holds the GPU clock: ${marker}`)
  }
  // Only one process at a time releases the lock of a dead campaign: a watchdog that came
  // late would release the lock of the campaign after it.
  const alone = (work) => {
    const guard = `${marker}.repair`
    for (;;) {
      try {
        writeFileSync(guard, String(process.pid), { flag: 'wx' })
        break
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      try {
        if (Date.now() - statSync(guard).mtimeMs > REPAIR_MS) rmSync(guard, { force: true })
      } catch {
        /* released meanwhile */
      }
      pause(50)
    }
    try {
      return work()
    } finally {
      rmSync(guard, { force: true })
    }
  }

  return {
    /** Who has the lock: 'none', 'alive', or 'dead' for a campaign that is gone. */
    holder() {
      const m = read()
      return m ? (alive(m) ? 'alive' : 'dead') : 'none'
    },
    /** Release a lock that a campaign left when it was killed. */
    repair() {
      if (!read() || held) return false
      return alone(() => {
        const m = read()
        if (!m) return false
        refuseIfHeld(m)
        log('releasing the GPU clock lock that an earlier campaign left')
        if (!resetClock()) throw new Error('the GPU clock lock of an earlier campaign cannot be released')
        return true
      })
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
      try {
        watch(marker)
      } catch (e) {
        this.release()
        throw e
      }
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
