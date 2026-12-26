// ODX reference runs beside a WebSfM run: the program's Docker image is driven by its HTTP API
// (NodeODX) with the run's photos and the cell sizes of its DEM and orthophoto, a DSM and
// otherwise its defaults. It is a black box: photos and public options in; its log, resource
// samples (container_sampler.py) and output files out.
//
//   node scripts/bench/ref/odx.mjs --run <websfm run.json>
//        [--images <dir>]     the photos (default: the run's)
//        [--limit <n>]        the first n photos by file name (default: the run's)
//        [--out <dir>]        a new folder, or one of this command to go on with
//                             (default exp/<date>-scratch/odx-<name>-<time>)
//        [--name <dataset>]   the dataset's name in the record (default: the photo folder's parent)
//        [--repeat <n>]       until n runs have ended well (default 1)
//        [--mode memory|time] time: at night on an idle, cool machine, the GPU clock locked, no
//                             second container and no disk walk (default memory)
//        [--run-minutes <n>]  how long a run takes, so that the first timed one ends before morning
//        [--threads <n>]      the program's own limit (default: all the machine's)
//        [--cpuset <list>]    the CPUs the container may use, e.g. 24-31 (default: all)
//        [--memory <size>]    memory limit, swap included, e.g. 16g (default: none)
//        [--no-gpu]           no GPU in the container
//        [--ortho-cm <x> --dem-cm <y>]  cell sizes instead of the run's (--run is then optional)
//        [--image <ref>]      a local Docker image (default webodm/nodeodx:gpu; never pulled)
//        [--keep]             keep the server's data folder, of a failed run too
//   node scripts/bench/ref/odx.mjs --rebuild <dir>     the records again, from the runs' files
//
// It ends with 0 (done), 1 (failed) or 2 (not run: the night ended; start it again).
//
// <dir> gets records.jsonl (one line a run), summary.json (the medians) and runs/<n>/, each with
// its record, odx-log.jsonl and odx.log, samples.jsonl, run-state.json and products/ (orthophoto,
// DSM, point cloud, shots, odx.cameras.json, textured model).
// The container is on an internal network of its own (no way out of this computer), reached at
// its address there; it, the network and the second container are removed at the end, after an
// error, after Ctrl+C and, by the sampler, when this process is killed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { availableParallelism, constants, release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import exifr from 'exifr'
import { driverHash } from '../campaign/driver.mjs'
import { createClockLock, processIdentity, releaseAtEnd } from '../campaign/gpu-lock.mjs'
import { changedKey, GPU_CLOCK_MHZ } from '../campaign/plan.mjs'
import { readRecords, RECORDS } from '../campaign/records.mjs'
import { systemSensors } from '../campaign/run.mjs'
import { freeBytes, MIN_FREE_BYTES } from '../inputs/inputs.mjs'
import { checkOut, scratchOut } from '../lib/paths.mjs'
import { fileHash, gitState, machine, photoList } from '../lib/record.mjs'
import { cellsOfRun, diskShortage, parseBytes, PHOTO_PATTERN, referenceOf, taskOptions } from './odxRecord.mjs'
import { repeatRuns, summaryOf } from './odxRepeat.mjs'
import { docker, finish, prepareRun, recover, SAMPLER, sleepUntil, writeJson } from './odxRun.mjs'

const STATE = 'odx.json'
const EXIT = { 'done': 0, 'failed': 1, 'not run': 2 }

const { values: args } = parseArgs({
  options: {
    ...Object.fromEntries(
      [
        'run',
        'images',
        'limit',
        'out',
        'name',
        'repeat',
        'mode',
        'run-minutes',
        'threads',
        'cpuset',
        'memory',
        'ortho-cm',
        'dem-cm',
        'image',
        'rebuild',
      ].map((k) => [k, { type: 'string' }]),
    ),
    'no-gpu': { type: 'boolean' },
    'keep': { type: 'boolean' },
  },
})

const runFolders = async (out) => {
  const runs = join(out, 'runs')
  return existsSync(runs) ? (await readdir(runs)).sort().map((name) => join(runs, name)) : []
}

/** records.jsonl and summary.json of a command's folder, from the records of its runs. */
async function gather(out) {
  const records = (await runFolders(out)).flatMap((dir) => readRecords(dir))
  writeFileSync(join(out, RECORDS), records.map((r) => JSON.stringify(r) + '\n').join(''))
  const summary = summaryOf(records)
  writeJson(join(out, 'summary.json'), summary)
  return { records, summary }
}

function print(summary) {
  const gib = (bytes) => (bytes == null ? '-' : (bytes / 2 ** 30).toFixed(2))
  const row = (cells) => console.log(cells.map((c, i) => (i ? c.padStart(i === 2 ? 17 : 8) : c.padEnd(20))).join(' '))
  console.log(`medians of ${summary.runs} runs`)
  row(['stage', 'wall s', 'lowest-highest', 'CPU s', 'GPU s', 'PSS GiB', 'VRAM GiB', 'disk GiB'])
  for (const [stage, s] of [...Object.entries(summary.stages), ['total', summary.total]]) {
    const wall = s.wallSeconds
    row([
      stage,
      wall?.median.toFixed(1) ?? '-',
      wall ? `${wall.min.toFixed(1)}-${wall.max.toFixed(1)}` : '-',
      s.cpuSeconds?.median.toFixed(0) ?? '-',
      s.gpuBusySeconds?.median.toFixed(0) ?? '-',
      gib(s.peakPssBytes?.median),
      gib(s.peakVramBytes?.median),
      gib(s.peakDiskBytes?.median),
    ])
  }
  const count = (key) => summary.counts[key]?.median.toLocaleString('en') ?? '-'
  console.log(
    `${count('faces')} faces, ${count('orthoMeshFaces')} in the orthophoto's own mesh, ` +
      `${count('points')} dense points, ${count('registered')} photos registered`,
  )
  for (const reason of summary.notComparable) console.log(`NOT COMPARABLE: ${reason}`)
}

if (args.rebuild) {
  const dir = resolve(args.rebuild)
  const folders = await runFolders(dir)
  if (!folders.length) console.log(JSON.stringify(await finish(dir), null, 2))
  else {
    for (const folder of folders) if (existsSync(join(folder, RECORDS))) await finish(folder)
    print((await gather(dir)).summary)
  }
  process.exit(0)
}

// ── what to run ──
const numberOf = (key, fallback, valid = (v) => v > 0) => {
  const v = Number(args[key] ?? fallback)
  if (!valid(v)) throw new Error(`--${key} ${args[key]}`)
  return v
}
const count = (v) => Number.isInteger(v) && v > 0
const run = args.run ? JSON.parse(await readFile(args.run, 'utf8')) : null
const images = resolve(args.images ?? run?.config?.images ?? '.')
if (!args.images && !run?.config?.images) throw new Error('give --images, or a --run that names them')
const limit = Number(args.limit ?? run?.config?.maxImages ?? 0)
const include = new RegExp(PHOTO_PATTERN)
let photos = (await readdir(images)).filter((f) => include.test(f)).sort()
if (limit > 0) photos = photos.slice(0, limit)
if (photos.length < 2) throw new Error(`no photos in ${images}`)
const { sha256, files, bytes: photoBytes } = photoList(images, { include: PHOTO_PATTERN, limit })

const mode = args.mode ?? 'memory'
if (!['memory', 'time'].includes(mode)) throw new Error('--mode memory|time')
const timed = mode === 'time'
const repeat = numberOf('repeat', 1, count)
const runMs = numberOf('run-minutes', 0, (v) => v >= 0) * 60_000
const threads = numberOf('threads', availableParallelism(), count)
const ofRun = cellsOfRun(run)
const orthoCm = Number(args['ortho-cm'] ?? ofRun.orthoCm)
const demCm = Number(args['dem-cm'] ?? ofRun.demCm)
const gpu = !args['no-gpu']
const options = taskOptions({ orthoCm, demCm, threads, gpu })
const image = args.image ?? 'webodm/nodeodx:gpu'
const imageId = docker('image', 'inspect', '--format', '{{.Id}}', image) // never pulls
const name = args.name ?? basename(dirname(images))

const codeHash = () => [driverHash(fileURLToPath(import.meta.url)), fileHash(SAMPLER)].join('-')
const environment = {
  computer: 'workstation',
  limitedProfile: null,
  threads,
  cpuset: args.cpuset ?? null,
  ramLimitBytes: args.memory ? parseBytes(args.memory) : null,
  gpu,
  gpuClockMHz: timed ? GPU_CLOCK_MHZ : null,
  driver: machine().driver,
  kernel: release(),
  orthoCellCm: orthoCm,
  demCellCm: demCm,
  referenceRun: args.run ? { sha256: fileHash(args.run), ...referenceOf(run) } : null,
}
// What must not change between the runs of one folder.
const fixed = { mode, code: codeHash(), imageId, dataset: sha256, options, environment }

const out = checkOut(args.out ? resolve(args.out) : scratchOut(`odx-${name}`), '--out')
const stateFile = join(out, STATE)
const earlier = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null
if (!earlier && existsSync(out) && (await readdir(out)).length)
  throw new Error(`${out} is not empty, and not a folder of this command`)
if (earlier?.runner && processIdentity(earlier.runner.pid) === earlier.runner.identity)
  throw new Error(`process ${earlier.runner.pid} is running in ${out}`)
const changed = earlier && changedKey(fixed, earlier.fixed)
if (changed) throw new Error(`"${changed}" changed since the runs in ${out} began: start a new folder (--out)`)
const refuseFullDisk = () => {
  const shortage = diskShortage({ free: freeBytes(out), photoBytes, keepFree: MIN_FREE_BYTES })
  if (shortage) throw new Error(shortage)
}
refuseFullDisk()

await mkdir(join(out, 'runs'), { recursive: true })
const state = { repeat, fixed, state: 'running', reason: null }
const save = (patch) => writeJson(stateFile, Object.assign(state, patch, { updatedAt: new Date().toISOString() }))
save({ runner: { pid: process.pid, identity: processIdentity(process.pid) } })

const log = (line) => console.log(`${new Date().toLocaleString()}  ${line}`)

// ── a signal: the first stops the run and cleans up, a second leaves at once ──
const abort = new AbortController()
let current = null
const lock = createClockLock({ log })
releaseAtEnd(lock, (signal) => {
  if (abort.signal.aborted) {
    current?.end()
    save({ state: 'interrupted', reason: signal, runner: null })
    process.exit(128 + constants.signals[signal])
  }
  log(`${signal}: stopping and removing the container (once more: leave at once)`)
  process.exitCode = 128 + constants.signals[signal]
  abort.abort(new Error(`stopped by ${signal}`))
})
const clock = { now: () => Date.now(), sleep: sleepUntil(abort.signal) }

const facts = {
  mode,
  build: { commit: gitState()?.sha ?? null, image, imageId, engineVersion: null, serverVersion: null },
  dataset: { name, files, sha256, variant: null, role: null },
  options,
  server: { skipPostProcessing: true },
  // The program takes the photos' GPS positions into its solve.
  positionsInSolve: (await exifr.gps(join(images, photos[0])).catch(() => null)) ? 'EXIF GPS' : 'none',
}

async function execute({ reading, nightEndMs }) {
  refuseFullDisk()
  if (codeHash() !== fixed.code) throw new Error('the code that measures changed: start a new folder (--out)')
  const last = (await runFolders(out)).at(-1)
  const folder = `runs/${String(Number(last ? basename(last) : 0) + 1).padStart(3, '0')}`
  current = prepareRun({
    dir: join(out, folder),
    facts: {
      ...facts,
      folder,
      nightEndMs,
      environment: {
        ...environment,
        load1: reading.load1,
        psiCpuSome10: reading.psiCpuSome10,
        cpuTempC: reading.cpuTempC,
        gpuTempC: reading.gpuTempC,
        otherGpuUsers: reading.gpuBusy?.length ?? null,
      },
    },
    images,
    photos,
    memory: args.memory ?? null,
    keep: !!args.keep,
    signal: abort.signal,
  })
  const record = await current.start()
  current = null
  await gather(out)
  return record
}

let end
try {
  lock.repair()
  for (const dir of await runFolders(out))
    if (!existsSync(join(dir, RECORDS)) && (await recover(dir, { keep: !!args.keep })))
      log(`${dir}: its runner left before the end; what it left behind is removed`)
  const { records } = await gather(out)
  log(
    `ODX ${image} on ${files} photos of ${name}: ${mode}, ${repeat} runs, ${threads} threads, ` +
      `${gpu ? 'GPU' : 'no GPU'} → ${out}`,
  )
  end = await repeatRuns({
    repeat,
    timed,
    records,
    runMs,
    gpuClockMHz: GPU_CLOCK_MHZ,
    clock,
    sensors: systemSensors,
    lock,
    execute,
    log,
    aborted: () => abort.signal.aborted,
  })
} catch (e) {
  end = { state: 'failed', reason: e.message }
}
save({ ...end, runner: null })
const { summary } = await gather(out)
if (summary.runs) print(summary)
log(`${end.state}${end.reason ? `: ${end.reason}` : ''}: ${join(out, RECORDS)}`)
process.exitCode ??= EXIT[end.state]
