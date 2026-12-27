// The course of a campaign with a fake clock, sensors, GPU lock and bench: the order of the
// runs, the waiting, the resume on the next night, and the clock released whatever happens.
import { describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCampaign } from './campaign.mjs'
import { createClockLock, END_SIGNALS, processIdentity } from './gpu-lock.mjs'
import { changedKey, readPlan } from './plan.mjs'
import { nightWindow, unmet } from './quiet.mjs'
import { compare } from './compare.mjs'
import { driverHash, moduleFiles, pageHash } from './driver.mjs'
import { tempDir } from './tempDir.testutil.mjs'

const at = (day, h, m = 0) => new Date(2027, 0, day, h, m).getTime()
const MINUTE = 60_000
const AT_WORK = { gpuBusy: 95, gpuMHz: 2092 }
const QUIET = { load1: 0.5, psiCpuSome10: 0, cpuTempC: 45, gpuTempC: 32, gpuBusy: [] }

/** A computer that does what the test says. `runs(n, run)` may change the n-th run's outcome. */
function world({ now = at(10, 23), mode = 'time', pairs = 6, runMin = 5, readings = [], runs, records = [] } = {}) {
  const w = { now, log: [], records: [...records], sides: [], locked: false, locks: 0, reads: 0, driver: 'd1' }
  w.options = {
    plan: { mode, pairs, proof: 'card', gpuClockMHz: 2100, night: { start: '22:00', end: '07:00' } },
    about: { campaign: 'c', driver: 'd1', builds: { A: {}, B: {} }, environment: { driver: '1', kernel: '2' } },
    driver: () => w.driver,
    records: w.records.slice(),
    append: (r) => w.records.push(r),
    clock: { now: () => w.now, sleep: async (ms) => void (w.now += ms) },
    sensors: { read: async () => ({ ...QUIET, ...readings[w.reads++] }) },
    lock: { lock: () => ((w.locked = true), w.locks++), release: () => (w.locked = false) },
    execute: async (run) => {
      expect(w.locked).toBe(true)
      w.sides.push(run.side)
      const startedAtMs = w.now
      w.now += runMin * MINUTE
      const out = {
        exit: 0,
        result: { browserVersion: '150', adapter: 'x', stages: { match: { seconds: run.side === 'A' ? 10 : 9 } } },
        samples: [{ t: startedAtMs, throttle: 0, ...AT_WORK }],
        startedAtMs,
        finishedAtMs: w.now,
      }
      return { ...out, ...(runs?.(w.sides.length, run) ?? {}) }
    },
    log: (text) => w.log.push(text),
  }
  w.run = () => runCampaign(w.options)
  return w
}

describe('order', () => {
  it('runs a warm-up pair, then ABBA BAAB in turn', async () => {
    const w = world()
    expect(await w.run()).toMatchObject({ state: 'done' })
    expect(w.sides.join('')).toBe('AB' + 'ABBA' + 'BAAB' + 'ABBA')
    expect(w.records.map((r) => r.pair)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6])
    expect(w.records[4]).toMatchObject({ schema: 2, block: 0, side: 'B', order: 'BA', night: '2027-01-10' })
    expect(w.records[4].environment).toMatchObject({ gpuClockMHz: 2100, load1: 0.5, browser: '150' })
    expect(w.locked).toBe(false)
    expect(compare(w.records)).toMatchObject({ pairs: 6, planned: 6, failures: [] })
  })

  it('takes an even number of pairs from 6 to 20', () => {
    const plan = { name: 'n', mode: 'time', proof: 'card', config: 'c.json', a: { build: 'a' }, b: { build: 'b' } }
    for (const pairs of [4, 7, 22, undefined]) expect(() => readPlan({ ...plan, pairs }, '/r')).toThrow(/pairs/)
    expect(readPlan({ ...plan, pairs: 20 }, '/r').a.build).toBe('/r/a')
    expect(readPlan({ ...plan, pairs: 2, proof: 'self-test' }, '/r').pairs).toBe(2)
    expect(() => readPlan({ ...plan, pairs: 'auto' }, '/r')).toThrow(/aa/)
  })
})

describe('the plan', () => {
  const base = { name: 'n', mode: 'quality', proof: 'card', config: 'c.json', a: { build: 'a' }, b: { build: 'b' } }
  const input = { set: 'aukerman', stage: 'depth', version: 1 }
  const variants = [
    { name: 'v1', exclude: ['1.jpg'] },
    { name: 'v2', reversePairs: true },
  ]

  it('takes a frozen input or variants of the photos, not both, and as it needs them', () => {
    expect(readPlan({ ...base, pairs: 6, input }, '/r').input).toEqual(input)
    expect(readPlan({ ...base, variants }, '/r').pairs).toBe(2)
    for (const [plan, error] of [
      [{ pairs: 6, input: { name: 'x', sha256: 'y' } }, /set/],
      [{ pairs: 6, input, b: { build: 'b', args: ['--stages', 'depth'] } }, /is the input's/],
      [{ variants, input }, /frozen input/],
      [{ variants, mode: 'time' }, /quality/],
      [{ variants, pairs: 8 }, /one a variant/],
      [{ variants: [variants[0], variants[0]] }, /of its own/],
      [{ variants: [{ name: 'v', include: 'a.jpg' }] }, /list/],
    ])
      expect(() => readPlan({ ...base, ...plan }, '/r')).toThrow(error)
  })

  it.each([['input'], ['variants']])('has changed when its %s is gone, new or another', (key) => {
    const [one, other] = [{ mode: 'quality' }, { mode: 'quality', [key]: [1] }]
    expect(changedKey(one, other)).toBe(key)
    expect(changedKey(other, one)).toBe(key)
    expect(changedKey(other, { ...one, [key]: [2] })).toBe(key)
    expect([changedKey(one, { ...one }), changedKey(other, { ...other })]).toEqual([null, null])
  })

  it('lets the stages follow each other as in the app where memory is measured', () => {
    const plan = { name: 'n', pairs: 6, config: 'c.json', a: { build: 'a' }, b: { build: 'b' } }
    const follows = (more) => readPlan({ ...plan, ...more }, '/r').followApp
    expect(follows({ mode: 'time', proof: 'card' })).toBe(false)
    expect(follows({ mode: 'memory', proof: 'card' })).toBe(true)
    expect(follows({ mode: 'time', proof: 'capacity' })).toBe(true)
    expect(follows({ mode: 'memory', proof: 'card', followApp: false })).toBe(false)
  })
})

describe('the code that measures', () => {
  it('ends the campaign when it changes', async () => {
    const w = world({ runs: (n) => void (n === 4 && (w.driver = 'd2')) })
    await expect(w.run()).rejects.toThrow(/changed during the campaign/)
    expect(w.sides).toHaveLength(4)
    expect(w.records.every((r) => r.driver === 'd1')).toBe(true)
    expect(w.locked).toBe(false)
  })

  it('is the runner with all it imports, the sampler, and the page of each build', () => {
    const driver = fileURLToPath(new URL('../websfm/run-bench.mjs', import.meta.url))
    const names = moduleFiles([driver]).map((f) => f.split('/').at(-1))
    expect(names).toEqual(expect.arrayContaining(['run-bench.mjs', 'accounting.js', 'follow.js', 'worker-heap.mjs']))
    expect(driverHash(driver)).toMatch(/^[0-9a-f]{64}$/)

    const tree = tempDir('tree-')
    const page = join(tree, 'tests/bench')
    mkdirSync(page, { recursive: true })
    expect(pageHash(tree)).toBeNull()
    writeFileSync(join(page, 'bench.js'), "import './probe.js'\nimport '/src/app.js'\nimport '../../src/x.js'\n")
    writeFileSync(join(page, 'probe.js'), 'a')
    const before = pageHash(tree)
    writeFileSync(join(page, 'other.test.js'), 'b')
    expect(pageHash(tree)).toBe(before)
    writeFileSync(join(page, 'probe.js'), 'c')
    expect(pageHash(tree)).not.toBe(before)
  })
})

describe('waiting', () => {
  it('starts no run while the machine is busy, and says why', async () => {
    const busy = { load1: 4.2, gpuBusy: [{ pid: 7, name: 'blender' }] }
    const w = world({ readings: [busy, busy, busy] })
    await w.run()
    expect(w.records[0].startedAt).toBe(new Date(at(10, 23) + 1.5 * MINUTE).toISOString())
    expect(w.log.filter((l) => l.startsWith('waiting'))).toEqual([
      'waiting: 1-minute load 4.2, not below 3; GPU used by blender (pid 7)',
    ])
  })

  it('counts a value that cannot be read as not met', () => {
    expect(unmet(QUIET)).toEqual([])
    expect(
      unmet({ ...QUIET, cpuTempC: 95, psiCpuSome10: null, gpuBusy: null, gpuTempC: 45 }).map((w) => w.key),
    ).toEqual(['psiCpuSome10', 'gpuTempC', 'gpuBusy'])
  })

  it('knows the night around a time', () => {
    const night = { start: '22:00', end: '07:00' }
    expect(nightWindow(at(10, 3), night)).toEqual({ startMs: at(9, 22), endMs: at(10, 7) })
    expect(nightWindow(at(10, 12), night)).toEqual({ startMs: at(10, 22), endMs: at(11, 7) })
    expect(nightWindow(at(10, 1), { start: '00:00', end: '06:00' })).toEqual({ startMs: at(10, 0), endMs: at(10, 6) })
  })

  it('waits for the night when started by day, and holds no lock meanwhile', async () => {
    const w = world({ now: at(10, 12) })
    const lockedAt = []
    w.options.lock.lock = () => ((w.locked = true), lockedAt.push(w.now))
    await w.run()
    expect(lockedAt[0]).toBe(at(10, 22))
  })

  it('does not wait in a memory campaign', async () => {
    const w = world({ now: at(10, 12), mode: 'memory', readings: [{ load1: 9 }] })
    await w.run()
    expect(w.records[0]).toMatchObject({ startedAt: new Date(at(10, 12)).toISOString(), night: null })
  })
})

describe('variants', () => {
  it('runs each once on either build, AB and BA in turn, with no warm-up, and names it', async () => {
    const w = world({ mode: 'quality', pairs: 2 })
    w.options.plan.variants = [{ name: 'v1' }, { name: 'v2' }]
    w.options.about.dataset = { name: 'd' }
    expect(await w.run()).toEqual({ state: 'done', reason: null })
    expect(w.records.map((r) => [r.side, r.pair, r.dataset.variant, r.warmup])).toEqual([
      ['A', 1, 'v1', false],
      ['B', 1, 'v1', false],
      ['B', 2, 'v2', false],
      ['A', 2, 'v2', false],
    ])
    expect(compare(w.records).pairs).toBe(2)
    // Done: a second start runs nothing.
    w.options.records = w.records.slice()
    await w.run()
    expect(w.sides).toHaveLength(4)
  })
})

describe('the morning limit', () => {
  it('starts no block that cannot end before it, and goes on the next night', async () => {
    // From 03:00 with runs of 30 min, the warm-up and one block of three fit before 07:00.
    const first = world({ now: at(10, 3), runMin: 30 })
    const end = await first.run()
    expect(end.state).toBe('not run')
    expect(end.reason).toMatch(/1 of 3/)
    expect(Math.max(...first.records.map((r) => Date.parse(r.finishedAt)))).toBeLessThanOrEqual(at(10, 7))
    expect(first.locked).toBe(false)

    const second = world({ now: at(10, 22), records: first.records, runMin: 30 })
    expect(await second.run()).toMatchObject({ state: 'done' })
    // Each night warms the machine up again, and only once.
    expect(second.sides.join('')).toBe('AB' + 'BAAB' + 'ABBA')
    expect(second.records.filter((r) => r.warmup).map((r) => r.attempt)).toEqual([1, 1, 2, 2])
    expect(compare(second.records).pairs).toBe(6)
  })

  it('does not warm up for a block that would not fit after it', async () => {
    const first = world({ now: at(10, 3), runMin: 30 })
    await first.run()
    const late = world({ now: at(11, 3, 30), records: first.records, runMin: 30 })
    expect(await late.run()).toMatchObject({ state: 'not run' })
    expect(late.sides).toEqual([])
  })

  it('is "not run" when the machine stays busy until the morning', async () => {
    const w = world({ readings: Array(2000).fill({ load1: 8 }) })
    expect(await w.run()).toMatchObject({ state: 'not run' })
    expect(w.sides).toEqual([])
    expect(w.locks).toBe(0)
  })
})

describe('runs that fail', () => {
  it('repeats the whole block after a throttled run', async () => {
    const w = world({ runs: (n) => (n === 4 ? { samples: [{ t: 0, throttle: 0x20, ...AT_WORK }] } : null) })
    expect(await w.run()).toMatchObject({ state: 'done' })
    expect(w.sides.join('')).toBe('AB' + 'AB' + 'ABBA' + 'BAAB' + 'ABBA')
    expect(w.records[3].result).toMatchObject({ state: 'rejected-noise', reason: 'thermal throttling of the GPU' })
    expect(w.records[4]).toMatchObject({ block: 0, attempt: 2, pair: 1 })
    expect(compare(w.records).pairs).toBe(6)
  })

  it('takes no time from a run whose throttling cannot be read', async () => {
    const unread = (n) =>
      n === 4
        ? {
            samples: [
              { t: 0, throttle: 0 },
              { t: 500, throttle: null },
            ],
          }
        : null
    const timed = world({ runs: unread })
    expect(await timed.run()).toMatchObject({ state: 'done' })
    expect(timed.records[3].result).toMatchObject({
      state: 'rejected-noise',
      reason: expect.stringContaining('cannot be read'),
    })
    expect(timed.sides).toHaveLength(2 + 2 + 12)
    // Heat changes no memory figure.
    const memory = world({ mode: 'memory', runs: unread })
    await memory.run()
    expect(memory.records[3].result.state).toBe('ok')
  })

  it('rejects a time from a GPU that did not work at the locked clock', async () => {
    const slow = (n) => (n === 4 ? { samples: [{ t: 0, throttle: 0x04, gpuBusy: 99, gpuMHz: 1950 }] } : null)
    const timed = world({ runs: slow })
    expect(await timed.run()).toMatchObject({ state: 'done' })
    expect(timed.records[3].result).toMatchObject({
      state: 'rejected-noise',
      reason: 'the GPU ran at another clock than 2100 MHz while it worked (1950 to 1950 MHz)',
    })
    const memory = world({ mode: 'memory', runs: slow })
    await memory.run()
    expect(memory.records[3].result.state).toBe('ok')
  })

  it('takes no time of an octree that was built while the project was still opening', async () => {
    const measured = async (stage, mode, overlapSeconds) => {
      const built = (n) => ({ seconds: 100, overlapSeconds: n === 4 ? overlapSeconds : 1 })
      const runs = (n) => ({ result: { browserVersion: '150', adapter: 'x', stages: { octree: built(n) } } })
      const w = world({ mode, runs })
      w.options.plan.input = { set: 's', stage, version: 1 }
      expect(await w.run()).toMatchObject({ state: 'done' })
      return w.records[3].result
    }
    expect(await measured('octree', 'time', 30)).toMatchObject({
      state: 'rejected-noise',
      reason: expect.stringContaining('30.0 % of octree'),
    })
    expect(await measured('octree', 'time', null)).toMatchObject({ state: 'rejected-noise' })
    // An octree of another stage's run, and a figure of memory, may have it.
    expect((await measured('dense', 'time', 30)).state).toBe('ok')
    expect((await measured('octree', 'memory', 30)).state).toBe('ok')
  })

  it('gives up after three rejected attempts', async () => {
    const w = world({ runs: (n) => (n > 2 ? { samples: [] } : null) })
    expect(await w.run()).toMatchObject({ state: 'failed', reason: expect.stringContaining('no readings') })
    expect(w.records.filter((r) => r.block === 0)).toHaveLength(3)
  })

  it.each([
    ['a crash', (n) => (n === 5 ? { exit: 1, result: null } : null), /crash/],
    ['another browser', (n) => (n === 5 ? { result: { browserVersion: '151', stages: {} } } : null), /browser/],
  ])('stops at %s, and releases the clock', async (name, runs, reason) => {
    const w = world({ runs })
    expect(await w.run()).toMatchObject({ state: 'failed', reason: expect.stringMatching(reason) })
    expect(w.records).toHaveLength(5)
    expect(w.locked).toBe(false)
  })

  it('releases the clock when a run throws', async () => {
    const w = world({
      runs: (n) => {
        if (n === 2) throw new Error('disk full')
      },
    })
    await expect(w.run()).rejects.toThrow('disk full')
    expect(w.locks).toBeGreaterThan(0)
    expect(w.locked).toBe(false)
  })
})

// What a child campaign does until it is ended. A test run that is killed closes its end of
// the child's input, so no child outlives it.
const UNTIL_PARENT_ENDS = `process.stdin.on('end', () => process.exit(1)).resume()
        setInterval(() => {}, 1000)`

describe('GPU clock lock', () => {
  const setup = ({ alive = {}, fail = () => false } = {}) => {
    const marker = join(tempDir('lock-'), 'sub', 'lock.json')
    const calls = []
    const watched = []
    const lock = createClockLock({
      marker,
      nvidiaSmi: (args) => (calls.push(args.join(' ')), { ok: !fail(args[0]), output: 'no' }),
      identity: (pid) => (pid === process.pid ? 'me' : (alive[pid] ?? null)),
      watch: (file) => {
        if (fail('watch')) throw new Error('no watchdog')
        watched.push(file)
      },
      log: () => {},
    })
    return { lock, marker, calls, watched }
  }

  it('locks, keeps a marker while it holds, and releases once', () => {
    const { lock, marker, calls, watched } = setup()
    lock.lock(2100)
    lock.lock(2100)
    expect(watched).toEqual([marker])
    expect(existsSync(marker)).toBe(true)
    lock.release()
    lock.close()
    expect(calls).toEqual(['-lgc 2100,2100', '-rgc'])
    expect(existsSync(marker)).toBe(false)
    expect(() => lock.lock(2100)).toThrow(/closed/)
  })

  it('releases the lock of a dead campaign, and leaves that of a live one', () => {
    const dead = setup()
    dead.lock.lock(2100) // makes the folder
    dead.lock.release()
    writeFileSync(dead.marker, JSON.stringify({ pid: 4242, identity: 'then' }))
    expect(dead.lock.repair()).toBe(true)
    expect(dead.calls.at(-1)).toBe('-rgc')
    expect(existsSync(dead.marker)).toBe(false)

    const live = setup({ alive: { 4242: 'then' } })
    live.lock.lock(2100)
    live.lock.release()
    writeFileSync(live.marker, JSON.stringify({ pid: 4242, identity: 'then' }))
    expect(() => live.lock.lock(2100)).toThrow(/another campaign/)
    expect(live.calls).toHaveLength(2)
  })

  it.skipIf(process.platform === 'win32').each(['SIGQUIT', ...END_SIGNALS.filter((s) => s !== 'SIGQUIT')])(
    'releases when %s ends the campaign',
    async (signal) => {
      const dir = tempDir('lock-')
      const calls = join(dir, 'calls')
      const campaign = `
        import { appendFileSync } from 'node:fs'
        import { createClockLock, releaseAtEnd } from ${JSON.stringify(new URL('./gpu-lock.mjs', import.meta.url).href)}
        const nvidiaSmi = (args) => (appendFileSync(${JSON.stringify(calls)}, args[0] + '\\n'), { ok: true, output: '' })
        const lock = createClockLock({ marker: ${JSON.stringify(join(dir, 'lock.json'))}, nvidiaSmi, watch: () => {} })
        releaseAtEnd(lock, () => process.exit(7))
        lock.lock(2100)
        ${UNTIL_PARENT_ENDS}`
      const child = spawn(process.execPath, ['--input-type=module', '-e', campaign])
      await new Promise((r) => child.stdout.once('data', r)) // "GPU clock locked"
      child.kill(signal)
      expect(await new Promise((r) => child.on('close', r))).toBe(7)
      expect(readFileSync(calls, 'utf8')).toBe('-lgc\n-rgc\n')
    },
  )

  // A campaign that is killed outright: its watchdog, with a `sudo` that only writes down
  // what it is asked.
  it.skipIf(process.platform !== 'linux')('is released by the watchdog when the campaign is killed', async () => {
    const dir = tempDir('lock-')
    const marker = join(dir, 'lock.json')
    const calls = join(dir, 'calls')
    writeFileSync(join(dir, 'sudo'), `#!/bin/sh\nprintf "%s\\n" "$*" >> ${calls}\n`)
    chmodSync(join(dir, 'sudo'), 0o755)
    const campaign = `
        import { createClockLock, startWatchdog } from ${JSON.stringify(new URL('./gpu-lock.mjs', import.meta.url).href)}
        const watch = (marker) => startWatchdog(marker, { service: false })
        createClockLock({ marker: ${JSON.stringify(marker)}, watch }).lock(2100)
        ${UNTIL_PARENT_ENDS}`
    const env = { ...process.env, PATH: dir + delimiter + process.env.PATH }
    const child = spawn(process.execPath, ['--input-type=module', '-e', campaign], { env })
    await new Promise((r) => child.stdout.once('data', r))
    await new Promise((r) => setTimeout(r, 1500))
    expect(readFileSync(calls, 'utf8')).toBe('-n nvidia-smi -lgc 2100,2100\n')
    expect(JSON.parse(readFileSync(marker, 'utf8')).identity).toBe(processIdentity(child.pid))
    child.kill('SIGKILL')
    for (let i = 0; i < 100 && existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100))
    expect(readFileSync(calls, 'utf8')).toBe('-n nvidia-smi -lgc 2100,2100\n-n nvidia-smi -rgc\n')
    expect(existsSync(marker)).toBe(false)
  })

  it('releases after a failed lock, and keeps the marker after a failed release', () => {
    const noLock = setup({ fail: (arg) => arg === '-lgc' })
    expect(() => noLock.lock.lock(2100)).toThrow(/cannot be locked/)
    expect(noLock.calls).toEqual(['-lgc 2100,2100', '-rgc'])
    expect(existsSync(noLock.marker)).toBe(false)

    // No lock without a watchdog.
    const alone = setup({ fail: (arg) => arg === 'watch' })
    expect(() => alone.lock.lock(2100)).toThrow(/no watchdog/)
    expect(alone.calls).toEqual(['-rgc'])

    const noRelease = setup({ fail: (arg) => arg === '-rgc' })
    noRelease.lock.lock(2100)
    noRelease.lock.release()
    expect(existsSync(noRelease.marker)).toBe(true)
  })
})
