// The pure parts of the ODX reference runner: the options it asks for, the stages it reads
// from the program's log, the record, the course of repeated runs, and the cameras it hands to
// the scorers; and its sampler against processes that end.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import proj4 from 'proj4'
import { describe, expect, it } from 'vitest'
import { cameraCenter } from '../../../src/core/sfm/geometry.js'
import { runModel } from '../score/lib/inputs.mjs'
import { crsDefinition } from '../score/lib/frames.mjs'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { benchmarkSeconds } from './odmFiles.mjs'
import {
  camerasExport,
  cellsOfRun,
  diskShortage,
  parseBytes,
  recordOf,
  stagesFromLog,
  taskOptions,
} from './odxRecord.mjs'
import { repeatRuns, summaryOf } from './odxRepeat.mjs'

const line = (t, text) => ({ t, line: text })
const LOG = [
  line(1000, '[INFO]    Initializing'),
  line(2000, '\u001b[94m[INFO]    Running dataset stage\u001b[0m'),
  line(4000, '[INFO]    Finished dataset stage'),
  line(4000, '[INFO]    Running opensfm stage'),
  line(9000, '[INFO]    Finished opensfm stage'),
  line(9500, '[INFO]    ODM app finished'),
]

describe('the options of an ODX task', () => {
  it('takes the cell sizes of the WebSfM run, and limits threads and memory', () => {
    const cells = cellsOfRun({ stages: { ortho: { gsd: 0.06005770318 }, dem: { gsd: 0.1006044651 } } })
    expect(cells).toEqual({ orthoCm: 6.0058, demCm: 10.0604 })
    const values = (o) => Object.fromEntries(taskOptions(o).map((x) => [x.name, x.value]))
    expect(values({ ...cells, threads: 8, gpu: true })).toEqual({
      'dsm': true,
      'orthophoto-resolution': 6.0058,
      'dem-resolution': 10.0604,
      'max-concurrency': 8,
    })
    expect(values({ ...cells, threads: 8, gpu: false })['no-gpu']).toBe(true)
    expect(() => values({ ...cellsOfRun({ stages: {} }), threads: 8 })).toThrow(/cell sizes/)
    expect(parseBytes('16g')).toBe(16 * 2 ** 30)
  })

  it('needs room on the disk for the data of a run beside what must stay free', () => {
    const disk = { photoBytes: 1e9, keepFree: 200e9 }
    expect(diskShortage({ ...disk, free: 201e9 })).toMatch(/201 GB free.*200 GB must stay free/)
    expect(diskShortage({ ...disk, free: 300e9 })).toBeNull()
  })
})

describe('the record of an ODX run', () => {
  it('reads the stages from the log, and ends one that did not finish with the log', () => {
    expect(stagesFromLog(LOG)).toEqual([
      { name: 'dataset', startEpochMs: 2000, endEpochMs: 4000, ok: true },
      { name: 'opensfm', startEpochMs: 4000, endEpochMs: 9000, ok: true },
    ])
    expect(stagesFromLog(LOG.slice(0, 4)).at(-1)).toMatchObject({ name: 'opensfm', endEpochMs: 4000, ok: false })
  })

  // 21 samples, one every half second from 0, that say what a campaign asks of a timed run.
  const samples = Array.from({ length: 21 }, (_, i) => ({
    t: i * 500,
    pssBytes: i === 12 ? 900 : 100,
    cpuS: i,
    vramBytes: null,
    oomKills: 0,
    throttle: 0,
    gpuBusy: 90,
    gpuMHz: 2692,
  }))
  const products = {
    orthophoto: { cellCm: 6.0052, cellHeightCm: 6.0052 },
    dsm: { cellCm: 10.0604, cellHeightCm: 10.0604 },
    cloud: { points: 1000 },
    texturedModel: { faces: 50 },
  }
  const environment = { threads: 8, orthoCellCm: 6.0058, demCellCm: 10.0604 }
  const facts = { mode: 'memory', completed: true, environment, products }

  it('gives each stage its time and resources, and says how the run ended', () => {
    const record = recordOf({ facts, log: LOG, samples, reported: { opensfm: 5 } })
    expect(record).toMatchObject({ schema: 2, proof: 'baseline', engine: 'odx', result: { state: 'ok' } })
    expect(record.stages.opensfm).toMatchObject({
      wallSeconds: 5,
      reportedSeconds: 5,
      cpuSeconds: 10,
      peakPssBytes: 900,
      peakVramBytes: null,
    })
    expect(record.total).toMatchObject({ wallSeconds: 7, cpuSeconds: 14 })
    expect(record.counts).toMatchObject({ faces: 50, points: 1000, orthoMeshFaces: null })
    const killed = recordOf({ facts, log: LOG.slice(0, 4), samples: [{ t: 0, oomKills: 1 }] })
    expect(killed.result.state).toBe('oom')
    expect(killed.stages.opensfm.ok).toBe(false)
  })

  it('gives a stage whose two lines came in one reading the program’s own time, or null', () => {
    const reported = benchmarkSeconds('split runtime: 7e-05 seconds\ndataset runtime: 0.317411 seconds\n')
    expect(reported).toEqual({ split: 7e-5, dataset: 0.317411 })
    const at4 = (name) => [line(4000, `Running ${name} stage`), line(4000, `Finished ${name} stage`)]
    const log = [...LOG.slice(0, 3), ...at4('split'), ...at4('merge'), ...LOG.slice(3)]
    const { stages, total } = recordOf({ facts, log, samples, reported })
    expect(stages.split).toMatchObject({ ok: true, wallSeconds: 7e-5, cpuSeconds: null, peakPssBytes: null })
    expect(stages.merge).toMatchObject({ ok: true, wallSeconds: null, engineSeconds: null, bytesWritten: null })
    expect(total).toMatchObject({ wallSeconds: 7, cpuSeconds: 14 })
  })

  it('is not comparable when a raster has another cell than the one asked for', () => {
    const withRaster = (key, raster) =>
      recordOf({ facts: { ...facts, products: { ...products, [key]: raster } }, log: LOG, samples })
    expect(recordOf({ facts, log: LOG, samples })).toMatchObject({ comparable: true, notComparable: null })
    expect(withRaster('dsm', { cellCm: 10.0604, cellHeightCm: 10.12 })).toMatchObject({
      comparable: false,
      notComparable: expect.stringMatching(/DEM is 10.0604 x 10.1200 cm, not the 10.0604 cm .*0.6 % off/),
    })
    expect(withRaster('orthophoto', null).notComparable).toBe('there is no orthophoto')
  })

  it('is rejected like a run of a campaign: heat, another clock, no readings, the morning', () => {
    const timed = {
      ...facts,
      mode: 'time',
      environment: { ...environment, gpuClockMHz: 2700 },
      finishedAt: '2026-01-02T05:00:00Z',
      nightEndMs: Date.parse('2026-01-02T06:00:00Z'),
    }
    const resultOf = (f, change = {}) =>
      recordOf({ facts: f, log: LOG, samples: samples.map((s) => ({ ...s, ...change })) }).result
    expect(resultOf(timed).state).toBe('ok')
    for (const [f, change, why] of [
      [facts, { throttle: 0x20 }, /thermal/],
      [timed, { throttle: 0x40 }, /thermal/],
      [timed, { throttle: null }, /cannot be read/],
      [timed, { gpuMHz: 2100 }, /another clock than 2700 MHz/],
      [timed, { gpuMHz: null }, /clock of the GPU cannot be read/],
      [{ ...timed, finishedAt: '2026-01-02T06:01:00Z' }, {}, /morning/],
    ])
      expect(resultOf(f, change)).toMatchObject({ state: 'rejected-noise', reason: expect.stringMatching(why) })
    expect(recordOf({ facts, log: LOG, samples: [] }).result.reason).toMatch(/no readings/)
  })
})

describe('repeated ODX runs', () => {
  const at = (day, hour) => new Date(2026, 0, day, hour).getTime()
  const QUIET = { load1: 0.5, psiCpuSome10: 0, cpuTempC: 40, gpuTempC: 30, gpuBusy: [] }
  const HOUR = 3_600_000

  // A machine whose clock only moves with a sleep or a run; `ends` are the states of the runs.
  function machine(now, { ends = [], reading = () => QUIET, runMs = HOUR } = {}) {
    const calls = []
    const say = []
    const clock = { now: () => now, sleep: async (ms) => void (now += ms) }
    const execute = async ({ nightEndMs }) => {
      calls.push(`run ${new Date(now).getDate()}/${new Date(now).getHours()}`)
      expect(nightEndMs == null || now + runMs <= nightEndMs).toBe(true)
      const startedAt = new Date(now).toISOString()
      now += runMs
      const state = ends.shift() ?? 'ok'
      return { startedAt, finishedAt: new Date(now).toISOString(), result: { state, reason: null } }
    }
    const lock = { lock: (mhz) => calls.push(`lock ${mhz}`), release: () => calls.push('release') }
    const sensors = { read: async () => reading(now) }
    return { calls, say, given: { clock, sensors, lock, execute, gpuClockMHz: 2700, log: (t) => say.push(t) } }
  }

  it('waits for the night and a quiet machine when times are measured, with the clock locked', async () => {
    const busyUntil23 = (now) => (now < at(1, 23) ? { ...QUIET, load1: 9 } : QUIET)
    const { calls, say, given } = machine(at(1, 19), { reading: busyUntil23 })
    expect(await repeatRuns({ ...given, repeat: 2, timed: true, records: [] })).toMatchObject({ state: 'done' })
    expect(calls).toEqual(['lock 2700', 'run 1/23', 'lock 2700', 'run 2/0', 'release'])
    expect(say.join()).toMatch(/waiting: for the night.*waiting: 1-minute load 9/)
  })

  it('does not run when the night ends first, and goes on with what is missing', async () => {
    const first = machine(at(1, 19), { runMs: 5 * HOUR })
    const end = await repeatRuns({ ...first.given, repeat: 3, timed: true, records: [], runMs: 5 * HOUR })
    expect(end).toMatchObject({ state: 'not run', reason: expect.stringMatching(/1 of 3 runs done/) })
    const done = { startedAt: 0, finishedAt: 0, result: { state: 'ok' } }
    const second = machine(at(2, 19))
    const records = [done, { ...done, result: { state: 'rejected-noise' } }]
    expect((await repeatRuns({ ...second.given, repeat: 3, timed: true, records })).state).toBe('done')
    expect(second.calls.filter((c) => c.startsWith('run'))).toHaveLength(2)
  })

  it('repeats a run that noise spoiled up to three times, and stops at a crash', async () => {
    const runs = async (ends) => {
      const { calls, given } = machine(at(1, 12), { ends })
      const { state } = await repeatRuns({ ...given, repeat: 1, timed: false, records: [] })
      return [state, calls.filter((c) => c.startsWith('run')).length, calls.some((c) => c.startsWith('lock'))]
    }
    expect(await runs(['rejected-noise', 'ok'])).toEqual(['done', 2, false])
    expect(await runs(Array(5).fill('rejected-noise'))).toEqual(['failed', 3, false])
    expect(await runs(['crash', 'ok'])).toEqual(['failed', 1, false])
  })

  it('gives the medians of the good runs with their spread, null where a run has no value', () => {
    const of = (wallSeconds, cpuSeconds, state = 'ok') => ({
      result: { state },
      comparable: true,
      counts: { faces: 10 },
      stages: { opensfm: { wallSeconds, cpuSeconds } },
      total: { wallSeconds: 2 * wallSeconds },
    })
    const summary = summaryOf([of(5, 1), of(9, null), of(6, 1), of(100, 1, 'rejected-noise')])
    expect(summary).toMatchObject({ runs: 3, comparable: true, counts: { faces: { median: 10 } } })
    expect(summary.stages.opensfm.wallSeconds).toEqual({ median: 6, min: 5, max: 9 })
    expect(summary.stages.opensfm.cpuSeconds).toBeNull()
    expect(summary.total.wallSeconds.median).toBe(12)
  })
})

const SAMPLER = join(dirname(fileURLToPath(import.meta.url)), 'container_sampler.py')
const PYTHON = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }

// A cgroup folder with other processes at each sample, and a GPU that tells of both.
const GPU_USE = `import json, os, sys
from types import SimpleNamespace as Of
sys.path.insert(0, sys.argv[1])
import container_sampler
folder, out = sys.argv[2], []
cgroup = container_sampler.Cgroup(folder)
gpu = Of(memory_by_pid=lambda: {}, busy=lambda: 50, utilization=lambda since: [Of(pid=7, sm=60), Of(pid=9, sm=30)])
for pids in ('7 8', '8', '8', ''):
    with open(os.path.join(folder, 'cgroup.procs'), 'w') as f:
        f.write(pids)
    out.append(cgroup.sample(gpu, 0)['gpuUtil'])
print(json.dumps(out))
`

describe.skipIf(process.platform !== 'linux')('the sampler of an ODX run', () => {
  it('counts the GPU use of a process that has ended since the sample before', () => {
    const args = ['-c', GPU_USE, dirname(SAMPLER), tempDir('odx-cgroup-')]
    expect(JSON.parse(execFileSync('python3', args, { encoding: 'utf8', env: PYTHON }))).toEqual([60, 60, 0, 0])
  })

  it('removes the container and its network, by their names, when its parent was killed', async () => {
    const dir = tempDir('odx-killed-')
    const called = join(dir, 'called')
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'bin/docker'), `#!/bin/sh\necho "$@" >> '${called}'\n`)
    chmodSync(join(dir, 'bin/docker'), 0o755)
    const out = join(dir, 'samples.jsonl')
    const argv = [
      ...['-B', SAMPLER, '--sensors-only', '--container', 'odx-1', '--network', 'odx-1-net', '--image', 'none'],
      ...['--cgroup', dir, '--data', dir, '--out', out],
    ]
    const parent = `require('node:child_process').spawn('python3', [...${JSON.stringify(argv)}, '--parent', String(process.pid)])
setInterval(() => {}, 1000)`
    const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }
    const runner = spawn(process.execPath, ['-e', parent], { env, stdio: 'ignore' })
    const until = async (ready) => {
      for (let i = 0; i < 100 && !ready(); i++) await new Promise((r) => setTimeout(r, 100))
    }
    const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
    await until(() => lines(out).length)
    expect(lines(called)).toEqual([])
    runner.kill('SIGKILL')
    await until(() => lines(called).length > 1)
    expect(lines(called)).toEqual(['rm -f odx-1', 'network rm odx-1-net'])
  })
})

describe('the cameras of an ODX run', () => {
  it('are a cameras export the scorers read, with the centres of the shots file', () => {
    const [lon, lat] = [-81.75, 41.3]
    const shots = {
      features: [
        {
          geometry: { type: 'Point', coordinates: [lon, lat, 250] },
          // Half a turn about the east axis: a camera that looks straight down.
          properties: { filename: 'a.JPG', rotation: [Math.PI, 0, 0] },
        },
      ],
    }
    const model = runModel(camerasExport(shots, { crs: 'EPSG:32617', positionsInSolve: 'EXIF GPS' }))
    const { R, t } = model.cameras.get('a')
    const [e, n] = proj4(crsDefinition('EPSG:4326'), crsDefinition('EPSG:32617')).forward([lon, lat])
    const centre = cameraCenter({ R, t }).map((v, i) => v + model.georef.sim.t[i])
    ;[e, n, 250].forEach((v, i) => expect(centre[i]).toBeCloseTo(v, 6))
    expect(R[2][2]).toBeCloseTo(-1, 9)
  })
})
