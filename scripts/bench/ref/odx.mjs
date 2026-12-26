// ODX reference run beside a WebSfM run: the program's Docker image is driven by its HTTP API
// (NodeODX) with the run's photos and the cell sizes of its DEM and orthophoto, a DSM and
// otherwise its defaults. It is a black box: photos and public options in; its log, resource
// samples (container_sampler.py) and output files out.
//
//   node scripts/bench/ref/odx.mjs --run <websfm run.json>
//        [--images <dir>]     the photos (default: the run's)
//        [--limit <n>]        the first n photos by file name (default: the run's)
//        [--out <dir>]        a new folder (default exp/<date>-scratch/odx-<name>-<time>)
//        [--name <dataset>]   the dataset's name in the record (default: the photo folder's parent)
//        [--threads <n>]      CPU threads of the container (default: the run's, else all)
//        [--cpuset <list>]    which CPUs (default: whole cores, in order)
//        [--memory <size>]    memory limit, swap included, e.g. 16g (default: none)
//        [--no-gpu]           no GPU in the container
//        [--mode memory|time] time: no second container and no disk walk (default memory)
//        [--ortho-cm <x> --dem-cm <y>]  cell sizes instead of the run's (--run is then optional)
//        [--image <ref>]      a local Docker image (default webodm/nodeodx:gpu; never pulled)
//        [--keep]             keep the server's data folder
//   node scripts/bench/ref/odx.mjs --rebuild <dir>     the record again, from a run's files
//
// <dir> gets records.jsonl (one line), odx-log.jsonl and odx.log, samples.jsonl, run-state.json
// and products/ (orthophoto, DSM, point cloud, shots, odx.cameras.json, textured model).
// The container is on an internal network of its own (no way out of this computer), reached at
// its address there; it, the network and the second container are removed at the end, after an
// error and after Ctrl+C too.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, openAsBlob, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { availableParallelism, release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import exifr from 'exifr'
import { parseLines, RECORDS } from '../campaign/records.mjs'
import { readOnce, systemSensors } from '../campaign/run.mjs'
import { checkOut, scratchOut } from '../lib/paths.mjs'
import { fileHash, gitState, machine, photoList } from '../lib/record.mjs'
import { benchmarkSeconds } from './odmFiles.mjs'
import { collectProducts } from './odxProducts.mjs'
import { cellsOfRun, cpusetFor, parseBytes, PHOTO_PATTERN, recordOf, taskOptions } from './odxRecord.mjs'

const SAMPLER = join(dirname(fileURLToPath(import.meta.url)), 'container_sampler.py')
const POLL_MS = 500
const UPLOAD_BATCH = 8

const { values: args } = parseArgs({
  options: {
    ...Object.fromEntries(
      [
        'run',
        'images',
        'limit',
        'out',
        'name',
        'threads',
        'cpuset',
        'memory',
        'mode',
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

const docker = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
const text = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

const saveFacts = (dir, facts) => writeFile(join(dir, 'run-state.json'), JSON.stringify(facts, null, 2) + '\n')

/**
 * The products and records.jsonl from the files of a run's folder: at the end of a run, and
 * again with --rebuild (nothing is run a second time).
 */
async function finish(dir) {
  const facts = await readJson(join(dir, 'run-state.json'))
  if (facts.completed) {
    facts.products = await collectProducts(dir, facts)
    await saveFacts(dir, facts)
  }
  const record = recordOf({
    facts,
    log: parseLines(text(join(dir, 'odx-log.jsonl'))),
    samples: parseLines(text(join(dir, 'samples.jsonl'))),
    reported: benchmarkSeconds(text(join(dir, 'products/benchmark.txt'))),
  })
  await writeFile(join(dir, RECORDS), JSON.stringify(record) + '\n')
  return record
}

if (args.rebuild) {
  console.log(JSON.stringify(await finish(resolve(args.rebuild)), null, 2))
  process.exit(0)
}

// ── what to run ──
const run = args.run ? await readJson(args.run) : null
const images = resolve(args.images ?? run?.config?.images ?? '.')
if (!args.images && !run?.config?.images) throw new Error('give --images, or a --run that names them')
const limit = Number(args.limit ?? run?.config?.maxImages ?? 0)
const include = new RegExp(PHOTO_PATTERN)
let photos = (await readdir(images)).filter((f) => include.test(f)).sort()
if (limit > 0) photos = photos.slice(0, limit)
if (photos.length < 2) throw new Error(`no photos in ${images}`)
const { sha256, files } = photoList(images, { include: PHOTO_PATTERN, limit })

const ofRun = cellsOfRun(run)
const orthoCm = Number(args['ortho-cm'] ?? ofRun.orthoCm)
const demCm = Number(args['dem-cm'] ?? ofRun.demCm)
const threads = Number(args.threads ?? run?.config?.threads ?? run?.config?.workers ?? availableParallelism())
const gpu = !args['no-gpu']
const mode = args.mode ?? 'memory'
if (!['memory', 'time'].includes(mode)) throw new Error('--mode memory|time')
const options = taskOptions({ orthoCm, demCm, threads, gpu })
const siblings = Array.from({ length: availableParallelism() }, (_, i) =>
  text(`/sys/devices/system/cpu/cpu${i}/topology/thread_siblings_list`).trim(),
)
const cpuset = args.cpuset ?? cpusetFor(siblings, threads)
const ramLimitBytes = args.memory ? parseBytes(args.memory) : null
const image = args.image ?? 'webodm/nodeodx:gpu'
const imageId = docker('image', 'inspect', '--format', '{{.Id}}', image) // never pulls
const name = args.name ?? basename(dirname(images))

const out = checkOut(args.out ? resolve(args.out) : scratchOut(`odx-${name}`), '--out')
if (existsSync(out) && (await readdir(out)).length) throw new Error(`${out} is not empty`)
const data = join(out, 'data')
await mkdir(data, { recursive: true })

const cname = `wsfm-odx-${process.pid}-${Date.now().toString(36)}`
const network = `${cname}-net`

// ── Ctrl+C: the first stops the run and cleans up, a second removes the container at once ──
const abort = new AbortController()
const removeContainers = () => {
  for (const c of [`${cname}-mem`, cname]) spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' })
  spawnSync('docker', ['network', 'rm', network], { stdio: 'ignore' })
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => {
    if (abort.signal.aborted) {
      removeContainers()
      process.exit(130)
    }
    console.log(`\n== ${signal}: stopping and removing the container`)
    abort.abort(new Error(`stopped by ${signal}`))
  })

const sleep = (ms) =>
  new Promise((done, failed) => {
    abort.signal.throwIfAborted()
    const stop = () => {
      clearTimeout(timer)
      failed(abort.signal.reason)
    }
    const timer = setTimeout(() => {
      abort.signal.removeEventListener('abort', stop)
      done()
    }, ms)
    abort.signal.addEventListener('abort', stop, { once: true })
  })

let base = null
async function api(path, init) {
  const response = await fetch(base + path, { ...init, signal: abort.signal })
  const body = await response.json()
  if (!response.ok || body?.error) throw new Error(`${path.split('?')[0]}: ${body?.error ?? response.status}`)
  return body
}

async function startServer() {
  docker('network', 'create', '--internal', network)
  docker(
    'run',
    '-d',
    '--name',
    cname,
    '--network',
    network,
    ...(cpuset ? ['--cpuset-cpus', cpuset] : []),
    ...(ramLimitBytes ? ['--memory', args.memory, '--memory-swap', args.memory] : []),
    ...(gpu ? ['--gpus', 'all'] : []),
    '-v',
    `${data}:/var/www/data`,
    image,
  )
  const address = docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', cname)
  base = `http://${address}:3000`
  for (let i = 0; ; i++) {
    try {
      return await api('/info')
    } catch (e) {
      if (i >= 120) throw e
      await sleep(500)
    }
  }
}

async function startSampler() {
  const pid = docker('inspect', '--format', '{{.State.Pid}}', cname)
  const cgroup = /^0::(.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))[1]
  const file = join(out, 'samples.jsonl')
  const child = spawn(
    'python3',
    [
      '-B',
      SAMPLER,
      ...['--container', cname, '--image', image, '--cgroup', `/sys/fs/cgroup${cgroup}`],
      ...['--data', data, '--out', file],
      ...(mode === 'time' ? ['--sensors-only'] : []),
    ],
    { stdio: ['ignore', 'inherit', 'inherit'], detached: true },
  )
  const ended = new Promise((done) => child.on('close', done))
  for (let i = 0; i < 150 && !text(file).length; i++) await sleep(100)
  if (!text(file).length) throw new Error('the sampler wrote no line')
  return async () => {
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    await ended
    clearTimeout(timer)
  }
}

/** Create the task, upload the photos and run it, with its log lines stamped as they are read. */
async function runTask(facts) {
  const t0 = Date.now()
  const form = new FormData()
  form.set('name', name)
  form.set('options', JSON.stringify(options))
  // The server's own extras (map and point tiles) are not part of the program's pipeline.
  form.set('skipPostProcessing', 'true')
  const { uuid } = await api('/task/new/init', { method: 'POST', body: form })
  facts.uuid = uuid
  for (let i = 0; i < photos.length; i += UPLOAD_BATCH) {
    const batch = new FormData()
    for (const photo of photos.slice(i, i + UPLOAD_BATCH))
      batch.append('images', await openAsBlob(join(images, photo)), photo)
    await api(`/task/new/upload/${uuid}`, { method: 'POST', body: batch })
  }
  const committed = Date.now()
  await api(`/task/new/commit/${uuid}`, { method: 'POST' })
  facts.server = { ...facts.server, uploadSeconds: (committed - t0) / 1000 }

  const lines = createWriteStream(join(out, 'odx-log.jsonl'))
  const plain = createWriteStream(join(out, 'odx.log'))
  let read = 0
  try {
    for (;;) {
      // The state first: a finished task has written all its lines before the next read.
      const { status } = await api(`/task/${uuid}/info`)
      const news = await api(`/task/${uuid}/output?line=${read}`)
      const t = Date.now()
      for (const line of news) {
        lines.write(JSON.stringify({ t, line }) + '\n')
        plain.write(line + '\n')
        if (/\b(Running|Finished) \w+ stage\b/.test(line)) console.log(line)
      }
      read += news.length
      // NodeODX: 30 failed, 40 completed, 50 canceled.
      if ([30, 40, 50].includes(status.code) && !news.length) {
        facts.server.taskSeconds = (t - committed) / 1000
        if (status.code !== 40) throw new Error(status.errorMessage ?? `the task ended with status ${status.code}`)
        return
      }
      await sleep(POLL_MS)
    }
  } finally {
    await Promise.all([lines, plain].map((s) => new Promise((done) => s.end(done))))
  }
}

// ── one run ──

console.log(`== ODX ${image} on ${files} photos of ${name}: ${threads} threads, ${gpu ? 'GPU' : 'no GPU'} → ${out}`)
await readOnce(images)
const before = await systemSensors.read()
const facts = {
  mode,
  completed: false,
  error: null,
  build: { commit: gitState()?.sha ?? null, image, imageId, engineVersion: null, serverVersion: null },
  dataset: { name, files, sha256, variant: null, role: null },
  environment: {
    computer: 'workstation',
    limitedProfile: null,
    threads,
    cpuset,
    ramLimitBytes,
    gpu,
    driver: machine().driver,
    kernel: release(),
    load1: before.load1,
    psiCpuSome10: before.psiCpuSome10,
    cpuTempC: before.cpuTempC,
    gpuTempC: before.gpuTempC,
    otherGpuUsers: before.gpuBusy?.length ?? null,
    orthoCellCm: orthoCm,
    demCellCm: demCm,
    referenceRun: args.run ? { sha256: fileHash(args.run), commit: run.commit?.sha ?? null } : null,
  },
  options,
  server: { skipPostProcessing: true },
  // The program takes the photos' GPS positions into its solve.
  positionsInSolve: (await exifr.gps(join(images, photos[0])).catch(() => null)) ? 'EXIF GPS' : 'none',
  uuid: null,
  products: null,
}

let stopSampler = null
try {
  abort.signal.throwIfAborted()
  const info = await startServer()
  facts.build.engineVersion = `${info.engine ?? ''} ${info.engineVersion ?? ''}`.trim() || null
  facts.build.serverVersion = info.version ?? null
  stopSampler = await startSampler()
  await saveFacts(out, facts)
  await runTask(facts)
  facts.completed = true
} catch (e) {
  facts.error = e.message
  console.error(`error: ${e.message}`)
  process.exitCode = 1
} finally {
  await stopSampler?.()
  const oom = spawnSync('docker', ['inspect', '--format', '{{.State.OOMKilled}}', cname], { encoding: 'utf8' })
  if (oom.stdout?.trim() === 'true') facts.error = `out of memory: ${facts.error}`
  removeContainers()
  // The server runs as root: its files are given to this user by a container of the same image.
  const owner = `${process.getuid()}:${process.getgid()}`
  spawnSync(
    'docker',
    ['run', '--rm', '--network', 'none', '-v', `${data}:/data`, '--entrypoint', 'chown', image, '-R', owner, '/data'],
    {
      stdio: 'ignore',
    },
  )
}
await saveFacts(out, facts)
const record = await finish(out)
if (facts.completed && !args.keep) await rm(data, { recursive: true, force: true })
const gib = (bytes) => (bytes == null ? '-' : (bytes / 2 ** 30).toFixed(2))
console.log('stage                 wall s   CPU s   GPU s  PSS GiB  VRAM GiB  disk GiB')
for (const [stage, s] of [...Object.entries(record.stages), ['total', record.total]])
  console.log(
    `${stage.padEnd(20)} ${(s.wallSeconds?.toFixed(1) ?? '-').padStart(7)} ${(s.cpuSeconds?.toFixed(0) ?? '-').padStart(7)} ` +
      `${(s.gpuBusySeconds?.toFixed(0) ?? '-').padStart(7)} ${gib(s.peakPssBytes).padStart(8)} ` +
      `${gib(s.peakVramBytes).padStart(9)} ${gib(s.peakDiskBytes).padStart(9)}`,
  )
console.log(`${record.result.state}: ${join(out, RECORDS)}`)
