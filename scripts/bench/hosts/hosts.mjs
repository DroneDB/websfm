// The Linux computers a run can go to, and what of them goes into a command line there.

import { local } from '../lib/paths.mjs'

/** The only folder on such a computer that anything is written to, below the user's home. */
export const ROOT = 'websfm-bench'

const positive = (v) => typeof v === 'number' && v > 0

// What each computer must say of itself, and what the value has to be.
const FIELDS = {
  host: [(v) => /^[\w.@-]+$/.test(v ?? '') && !v.startsWith('-'), 'user@host'],
  computer: [(v) => /^[\w ,-]+$/.test(v ?? ''), 'what kind of computer it is, for the record'],
  gpu: [(v) => ['amd', 'intel', 'nvidia'].includes(v), 'amd, intel or nvidia'],
  cpus: [(v) => /^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(v ?? ''), 'the processors a run may use, as taskset takes them'],
  memoryGb: [positive, 'the most memory of a run'],
  keepFreeGb: [positive, 'the free memory below which a run is ended'],
  memBudgetGb: [positive, 'the memory budget of the app, for the whole tab'],
}
// What a computer may say besides.
const LIMITS = {
  startBelowC: [positive, 'the temperature from which no run begins'],
  endAboveC: [positive, 'the temperature above which a run is ended'],
  maxPhotos: [positive, 'the most photos of a run'],
  busyWith: [
    (v) => /^[\w.-]+$/.test(v ?? ''),
    "how the names of the Docker containers begin that are the owner's work, which no run may disturb",
  ],
  noGpuRuns: [(v) => typeof v === 'string' && v.trim() !== '', 'why no run may use its GPU'],
}

/**
 * The computer called `name` in "hosts" of scripts/bench/paths.local.json:
 * { name: { host, computer, … } } (README.md).
 */
export function hostNamed(name, all = local.hosts ?? {}) {
  const known = Object.keys(all)
  if (!known.length) throw new Error('no computers: set "hosts" in paths.local.json')
  const host = Object.hasOwn(all, name ?? '') ? all[name] : null
  if (!host) throw new Error(`--on is one of ${known.join(', ')}`)
  for (const [key, [good, what]] of Object.entries(FIELDS))
    if (!good(host[key])) throw new Error(`"${key}" of ${name} is ${what}`)
  // A limit that is misspelt would be none.
  for (const [key, value] of Object.entries(host)) {
    if (key in FIELDS) continue
    if (!(key in LIMITS)) throw new Error(`"${key}" of ${name} is not a setting`)
    const [good, what] = LIMITS[key]
    if (!good(value)) throw new Error(`"${key}" of ${name} is ${what}`)
  }
  // The record says what kind of computer it was, never which.
  const address = host.host.split('@')
  if ([name, ...address].some((w) => host.computer.includes(w)))
    throw new Error(`"computer" of ${name} names it: say what kind of computer it is`)
  return host
}

/**
 * The command that runs `argv` on the computer as a guest: alone (`lock`), at the lowest
 * priority, on its processors, in a unit of its own that its memory limit ends.
 */
export function guestCommand(host, unit, argv) {
  const limits = [`MemoryMax=${host.memoryGb}G`, 'MemorySwapMax=0', 'CPUWeight=1'].flatMap((p) => ['-p', p])
  return [
    // -E: the exit code when another run has the lock.
    ...['flock', '-n', '-E', String(BUSY), `${ROOT}/run.lock`],
    ...['systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit', unit, ...limits],
    ...['taskset', '-c', host.cpus, 'nice', '-n', '19', 'ionice', '-c', '3'],
    ...argv,
  ]
}

/** The exit code when a run did not begin: another one goes on, or the computer is not free for it. */
export const BUSY = 75

/** `words` as one command for the remote shell: only words that need no quoting. */
export function shellWords(words) {
  for (const w of words) if (!/^[\w./:,=@*-]+$/.test(w)) throw new Error(`"${w}" cannot go into a remote command`)
  return words.join(' ')
}
