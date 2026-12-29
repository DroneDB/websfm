// The sampler against real processes: it counts the processes of one browser profile, their
// children included, and keeps the CPU time of those that have ended.
import { describe, expect, it } from 'vitest'
import { tempDir } from './tempDir.testutil.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

// The sampler with a GPU that answers what it is told: per step the samples of the
// processes ([pid, percent], none: NVML has no new one) and the use of the whole GPU.
const GPU_USE = `import json, sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import sampler
browser, out = sampler.Browser('/none'), []
for now, samples, whole in json.loads(sys.argv[2]):
    found = None if samples is None else [SimpleNamespace(pid=p, sm=v) for p, v in samples]
    gpu = SimpleNamespace(utilization=lambda since: found, busy=lambda: whole)
    out.append(browser.gpu_use({7: {}}, gpu, 0, now))
print(json.dumps(out))
`

// The kernel's words of an AMD or Intel GPU, two samples a second apart: a client whose device
// file is open twice counts once, and the busiest engine is the use.
const DRM = `import json, sys
sys.path.insert(0, sys.argv[1])
import sampler
said = lambda client, ns: sampler.DrmGpu.parse(f'''drm-driver:\tx
drm-client-id:\t{client}
drm-pdev:\t0000:00:02.0
drm-memory-vram:\t2 MiB
drm-total-system0:\t9 MiB
drm-resident-system0:\t3 MiB
drm-engine-render:\t{ns} ns
drm-engine-copy:\t5 ns
drm-engine-capacity-render:\t1
''')
gpu, out = sampler.DrmGpu(), []
for now, found in ((1, []), (2, [said(1, 0), said(2, 0)]), (3, [said(1, 250000000), said(1, 250000000), said(2, 500000000)])):
    gpu.clients = lambda pids: {c: rest for c, *rest in found}
    out.append(list(gpu.sample([], now).values()))
print(json.dumps([sampler.DrmGpu.parse('pos: 0'), out]))
`

describe.skipIf(process.platform !== 'linux')('sampler', () => {
  it('reads memory and use of a GPU without NVML from the kernel', () => {
    const MiB = 2 ** 20
    const run = execFileSync('python3', ['-B', '-c', DRM, dirname(SAMPLER)], { encoding: 'utf8' })
    expect(JSON.parse(run)).toEqual([
      null,
      [
        [null, null, null],
        [4 * MiB, 6 * MiB, 0],
        [4 * MiB, 6 * MiB, 75],
      ],
    ])
  })

  it.each([
    ['one redraw of a desktop', [3, 0, 0, 0], false],
    ['a steady small load', [4, 4, 4, 4], false],
    ['a burst', [40, 0, 0, 0], true],
    ['a steady load', [5, 5, 5, 5], true],
  ])('names a process that uses the GPU by its mean load: %s', (_name, percents, named) => {
    const code = `import json, os, sys
sys.path.insert(0, sys.argv[1])
import sampler
print(len(sampler.gpu_users([{os.getpid(): p} if p else {} for p in json.loads(sys.argv[2])])))`
    const args = ['-B', '-c', code, dirname(SAMPLER), JSON.stringify(percents)]
    expect(execFileSync('python3', args, { encoding: 'utf8' }).trim()).toBe(named ? '1' : '0')
  })

  it('takes a missing GPU sample for idle only when the whole GPU is', () => {
    const steps = [
      [0, [], 40], // busy, but not a sample yet
      [
        1,
        [
          [7, 60],
          [8, 30],
        ],
        90,
      ],
      [1.5, [], 90], // none newer: the last one stands
      [4, [], 90], // for too long
      [5, [[8, 30]], 30], // another process alone
      [6, [], 0],
      [7, null, 0], // NVML failed
    ]
    const args = ['-c', GPU_USE, dirname(SAMPLER), JSON.stringify(steps)]
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    expect(JSON.parse(execFileSync('python3', args, { encoding: 'utf8', env }))).toEqual([
      null,
      60,
      60,
      null,
      0,
      0,
      null,
    ])
  })

  it('counts the browser of its profile alone, and what its ended processes used', async () => {
    const dir = tempDir('smp-')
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
