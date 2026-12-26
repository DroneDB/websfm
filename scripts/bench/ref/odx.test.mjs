// The pure parts of the ODX reference runner: the options it asks for, the stages it reads
// from the program's log, the record, and the cameras it hands to the scorers; and its sampler
// against processes that end.
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import proj4 from 'proj4'
import { describe, expect, it } from 'vitest'
import { cameraCenter } from '../../../src/core/sfm/geometry.js'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { runModel } from '../score/lib/inputs.mjs'
import { crsDefinition } from '../score/lib/frames.mjs'
import { camerasExport, cellsOfRun, cpusetFor, parseBytes, recordOf, stagesFromLog, taskOptions } from './odxRecord.mjs'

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
  it('takes the cell sizes of the WebSfM run, and limits threads, CPUs and memory', () => {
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
    // Four cores of two threads each, the second threads numbered after all the first ones.
    const siblings = [0, 1, 2, 3, 0, 1, 2, 3].map((c) => `${c},${c + 4}`)
    expect(cpusetFor(siblings, 4)).toBe('0,1,4,5')
    expect(cpusetFor(siblings, 8)).toBeNull()
    expect(parseBytes('16g')).toBe(16 * 2 ** 30)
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

  it('gives each stage its time and resources, and says how the run ended', () => {
    const samples = Array.from({ length: 21 }, (_, i) => ({
      t: i * 500,
      pssBytes: i === 12 ? 900 : 100,
      cpuS: i,
      vramBytes: null,
      oomKills: 0,
    }))
    const facts = { mode: 'memory', completed: true, environment: { threads: 8 } }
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
    const killed = recordOf({ facts, log: LOG.slice(0, 4), samples: [{ t: 0, oomKills: 1 }] })
    expect(killed.result.state).toBe('oom')
    expect(killed.stages.opensfm.ok).toBe(false)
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
