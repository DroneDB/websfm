// A run on a Linux computer that belongs to others: what of its settings is a limit and when
// the limit ends a run, and cli.mjs with its agent against a computer played on this one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { refuseGpuRun } from '../lib/otherComputers.mjs'
import { hostNamed, shellWords } from './hosts.mjs'
import { notNow, tooWarm } from './limits.mjs'

const HOST = {
  host: 'me@there',
  computer: 'server, 6 cores',
  gpu: 'amd',
  cpus: '0',
  memoryGb: 4,
  keepFreeGb: 0.001,
  memBudgetGb: 2,
}

describe('the settings of a computer', () => {
  it('takes only what it knows, and no name in the record', () => {
    expect(hostNamed('a1', { a1: { ...HOST, endAboveC: 88, busyWith: 'runner-' } })).toMatchObject(HOST)
    for (const wrong of [
      { cpus: '1;x' },
      { memoryGb: undefined },
      { endAboveC: '88' },
      { endAbove: 88 },
      { noGpuRuns: '' },
      { computer: 'a1, a server' },
      { computer: 'there' },
      { host: '-oProxyCommand=x' },
    ])
      expect(() => hostNamed('a1', { a1: { ...HOST, ...wrong } }), JSON.stringify(wrong)).toThrow()
    expect(() => hostNamed('b', { a1: HOST })).toThrow(/a1/)
    expect(() => shellWords(['a b'])).toThrow()
  })

  it('refuses a computer without GPU runs under each of its names', () => {
    const settings = {
      hosts: { a: { host: 'me@There', noGpuRuns: 'it hangs' }, b: { host: 'me@there' } },
      windows: { c: { host: 'other' } },
    }
    for (const host of ['me@there', 'root@THERE', 'there']) expect(() => refuseGpuRun(host, settings)).toThrow(/hangs/)
    expect(() => refuseGpuRun('other', settings)).not.toThrow()
    expect(() => refuseGpuRun('there', {})).not.toThrow()
  })
})

describe('the limits', () => {
  it('lets a run begin below the temperature and without work of the owner', () => {
    const at = (cpuTempC, gpuTempC = null, work = []) =>
      notNow({ startBelowC: 75, readings: { cpuTempC, gpuTempC }, work })
    expect(at(74.9)).toBeNull()
    expect(at(75)).toMatch(/75/)
    expect(at(60, 80)).toMatch(/80/)
    expect(at(null, 50)).toMatch(/cannot be read/)
    expect(at(50, 50, ['runner-1'])).toMatch(/runner-1/)
    expect(notNow({ startBelowC: null, readings: null, work: [] })).toBeNull()
  })

  it('ends a run above the temperature, and when nobody reads it', () => {
    const at = (sample, now = 1000) => tooWarm({ endAboveC: 88, sample, sinceMs: 0, now })
    expect(at({ t: 900, cpuTempC: 88, gpuTempC: 70 })).toBeNull()
    expect(at({ t: 900, cpuTempC: 88.1, gpuTempC: 70 })).toMatch(/88/)
    expect(at({ t: 900, cpuTempC: 60, gpuTempC: 90 })).toMatch(/90/)
    expect(at({ t: 900, cpuTempC: null, gpuTempC: 60 })).toMatch(/cannot be read/)
    expect(at(null)).toBeNull()
    expect(at(null, 20_000)).toMatch(/not read/)
    expect(at({ t: 900, cpuTempC: 60, gpuTempC: 60 }, 20_000)).toMatch(/not read/)
  })
})

// The other computer: a folder as its home, and its programs as scripts that answer from files.
const PROGRAMS = {
  // ssh <options> <host> <command>; rsync gives the user by -l and the command as words.
  'ssh': `echo ssh >> "$PLAYED/calls"
while [ "$1" = -o ] || [ "$1" = -l ]; do shift 2; done
shift
cd "$PLAYED/home" && exec sh -c "$*"`,
  'systemd-run': 'while [ "$1" != taskset ]; do shift; done; exec "$@"',
  'docker': 'cat "$PLAYED/work" 2>/dev/null; exit 0',
  // The sampler: one reading for --probe, else a line every 50 ms until it is told to stop.
  'python3': `line() { echo "{\\"t\\": $(date +%s%3N), \\"cpuTempC\\": $(cat "$PLAYED/temperature"), \\"gpuTempC\\": null}"; }
case "$*" in *--probe*) line; exit 0;; esac
while [ "$1" != --out ]; do shift; done
trap 'exit 0' TERM
while [ -d "$PLAYED" ]; do line >> "$2"; sleep 0.05; done`,
}
// The bench of a run: it goes on until the test ends it.
const BENCH = `import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
console.log('== gpu: amd gcn-5')
setInterval(() => {
  if (!existsSync(process.env.PLAYED)) process.exit(1) // the test is over
  if (!existsSync(join(process.env.PLAYED, 'bench-ends'))) return
  writeFileSync(join(dirname(process.argv[3]), 'run.json'), JSON.stringify({ stages: {} }))
  process.exit(0)
}, 20)
`

describe.skipIf(process.platform !== 'linux')('a run from here', () => {
  let top, out
  const at = (...parts) => join(top, ...parts)
  const there = (...parts) => at('home/websfm-bench', ...parts)
  const write = (name, text) => {
    mkdirSync(dirname(at(name)), { recursive: true })
    writeFileSync(at(name), typeof text === 'string' ? text : JSON.stringify(text))
  }
  const program = (name, text) => {
    write(name, `#!/bin/sh\n${text}\n`)
    chmodSync(at(name), 0o755)
  }
  beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), 'websfm-hosts-'))
    out = at('out')
    for (const [name, text] of Object.entries(PROGRAMS)) program(`bin/${name}`, text)
    write('bench.mjs', BENCH)
    program(
      'home/websfm-bench/node/bin/npm',
      `mkdir -p node_modules && cp "$PLAYED/bench.mjs" scripts/bench/websfm/run-bench.mjs`,
    )
    symlinkSync(process.execPath, there('node/bin/node'))
    write('temperature', '60')
    settings({ startBelowC: 75, endAboveC: 88, maxPhotos: 1, busyWith: 'runner-' })
    write('in/photos/a.jpg', 'x')
    write('in/build/index.html', 'x')
    write('in/build/frozen.json', { commit: 'c' })
    write('in/config.json', { name: 'a', images: at('in/photos'), stages: 'detect' })
  })
  afterEach(() => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const settings = (more) => write('local.json', { hosts: { a: { ...HOST, ...more } } })
  function start() {
    const words = ['run', '--on', 'a', '--config', at('in/config.json'), '--build', at('in/build'), '--out', out]
    const env = { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, PLAYED: top }
    const child = spawn(process.execPath, [join(import.meta.dirname, 'cli.mjs'), ...words], {
      env: { ...env, WEBSFM_BENCH_LOCAL: at('local.json') },
    })
    let text = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (text += d))
    return { child, text: () => text, ended: new Promise((done) => child.on('close', done)) }
  }
  const going = async (cli) => {
    while (!cli.text().includes('== gpu:') && cli.child.exitCode === null) await new Promise((r) => setTimeout(r, 20))
    expect(cli.text()).toContain('== gpu:')
  }
  const record = () => JSON.parse(readFileSync(join(out, 'records.jsonl'), 'utf8'))
  const nothingLeft = () => expect(readdirSync(there('runs'))).toEqual([])

  it('brings the record back and leaves no run there', async () => {
    const cli = start()
    await going(cli)
    write('bench-ends', '')
    expect(await cli.ended, cli.text()).toBe(0)
    expect(record()).toMatchObject({
      result: { state: 'ok' },
      dataset: { files: 1 },
      environment: { computer: HOST.computer, cpuMaxTempC: 60, limits: { endAboveC: 88, busyWith: 'runner-' } },
    })
    nothingLeft()
  })

  it.each([
    ['gets too warm', () => write('temperature', '88.5'), /89 °C, more than 88/],
    ["has its owner's work", () => write('work', 'runner-7\n'), /owner's work began \(runner-7\)/],
  ])('is ended when the computer %s, and recorded', async (_what, change, reason) => {
    const cli = start()
    await going(cli)
    change()
    expect(await cli.ended, cli.text()).toBe(1)
    expect(record().result).toMatchObject({ state: 'crash', reason: expect.stringMatching(reason) })
    nothingLeft()
  })

  it.each([
    ['is too warm', () => write('temperature', '75')],
    ["has its owner's work", () => write('work', 'runner-7\n')],
  ])('does not begin while the computer %s', async (_what, before) => {
    before()
    const cli = start()
    expect(await cli.ended, cli.text()).toBe(75)
    expect(cli.text()).not.toContain('== gpu:')
    expect(existsSync(out)).toBe(false)
    nothingLeft()
  })

  it.each([
    ['is marked as one without GPU runs', () => settings({ noGpuRuns: 'it hangs' }), /it hangs/],
    [
      'takes fewer photos',
      () => {
        settings({ maxPhotos: 1 })
        write('in/photos/b.jpg', 'x')
      },
      /at most 1/,
    ],
  ])('does not even connect when the computer %s', async (_what, before, reason) => {
    before()
    const cli = start()
    expect(await cli.ended).toBe(1)
    expect(cli.text()).toMatch(reason)
    expect(existsSync(at('calls'))).toBe(false)
  })
})
