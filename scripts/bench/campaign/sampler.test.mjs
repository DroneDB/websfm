// The sampler against real processes: it counts the processes of one browser profile, their
// children included, and keeps the CPU time of those that have ended.
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLines } from './records.mjs'

const SAMPLER = join(dirname(fileURLToPath(import.meta.url)), 'sampler.py')
const burn = 'import time\nwhile time.process_time() < 1: pass\n'
// A "browser": a child that burns a second of CPU and ends, then it stays.
const BROWSER = `import subprocess, sys, time
subprocess.run([sys.executable, '-c', ${JSON.stringify(burn)}])
print('ready', flush=True)
time.sleep(60)
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ended = (child) => new Promise((r) => child.on('close', r))

describe.skipIf(process.platform !== 'linux')('sampler', () => {
  it('counts the browser of its profile alone, and what its ended processes used', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smp-'))
    const profile = join(dir, 'profile')
    const out = join(dir, 'samples.jsonl')
    const lines = () => (existsSync(out) ? parseLines(readFileSync(out, 'utf8')) : [])
    const started = (argument) => spawn('python3', ['-c', BROWSER, argument])
    const mine = started(`--user-data-dir=${profile}`)
    const other = started(`--user-data-dir=${profile}-of-the-user`)
    const ready = [mine, other].map((c) => new Promise((r) => c.stdout.once('data', r)))
    const sampler = spawn('python3', [SAMPLER, '--profile', profile, '--out', out])
    try {
      await Promise.all(ready)
      mkdirSync(profile)
      writeFileSync(join(profile, 'data'), Buffer.alloc(2 ** 20, 1))
      await sleep(1600)
      const live = lines().at(-1)
      expect(live.cpuS).toBeGreaterThan(0.9)
      expect(live.cpuS).toBeLessThan(1.8) // not the other browser's second
      expect(live.pssBytes).toBeGreaterThan(2 ** 20)
      expect(live.pssBytes).toBeLessThan(2 ** 27)
      expect(live.profileBytes).toBeGreaterThanOrEqual(2 ** 20)

      mine.kill()
      await ended(mine)
      await sleep(1200)
      const after = lines().at(-1)
      expect(after.cpuS).toBeGreaterThanOrEqual(live.cpuS)
      expect(after.pssBytes).toBeNull()
    } finally {
      for (const c of [mine, other, sampler]) c.kill()
      await ended(sampler)
    }
  })
})
