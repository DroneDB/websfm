// One run of the ODX reference (odx.mjs): the program's container, driven by its HTTP API,
// the sampler beside it, and the record made from the files they leave in the run's folder.

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, openAsBlob, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLines, RECORDS } from '../campaign/records.mjs'
import { readOnce } from '../campaign/run.mjs'
import { benchmarkSeconds } from './odmFiles.mjs'
import { collectProducts } from './odxProducts.mjs'
import { recordOf } from './odxRecord.mjs'

export const SAMPLER = join(dirname(fileURLToPath(import.meta.url)), 'container_sampler.py')
const FACTS = 'run-state.json'
const POLL_MS = 500
const UPLOAD_BATCH = 8

// In a session of its own: Ctrl+C in a terminal goes to every process of the terminal's group,
// and must not end the command that removes a container.
const APART = { detached: true }
export const docker = (...argv) =>
  execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...APART }).trim()
const dockerQuiet = (...argv) => spawnSync('docker', argv, { stdio: 'ignore', ...APART })

const text = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

/** A sleep that ends with the signal's reason when it aborts. */
export const sleepUntil = (signal) => (ms) =>
  new Promise((done, failed) => {
    signal.throwIfAborted()
    const stop = () => {
      clearTimeout(timer)
      failed(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      done()
    }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })

/** Write a JSON file as a whole: a process killed while it writes leaves the one before. */
export function writeJson(file, value) {
  writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + '\n')
  renameSync(`${file}.tmp`, file)
}

/**
 * The products and records.jsonl from the files of a run's folder: at the end of a run, and
 * again with --rebuild (nothing is run a second time).
 */
export async function finish(dir) {
  const facts = JSON.parse(await readFile(join(dir, FACTS), 'utf8'))
  if (facts.completed) {
    facts.products = await collectProducts(dir, facts)
    writeJson(join(dir, FACTS), facts)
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

/**
 * Remove a run's containers and network, by their names, and give this user the files its
 * server wrote as root (a container of the same image does it).
 */
function cleanUp(dir, { container, network, build }) {
  dockerQuiet('rm', '-f', `${container}-mem`, container)
  dockerQuiet('network', 'rm', network)
  const data = join(dir, 'data')
  if (!existsSync(data)) return
  const owner = `${process.getuid()}:${process.getgid()}`
  const mount = ['-v', `${data}:/data`]
  dockerQuiet('run', '--rm', '--network', 'none', ...mount, '--entrypoint', 'chown', build.image, '-R', owner, '/data')
}

const removeData = (dir) => rmSync(join(dir, 'data'), { recursive: true, force: true })

/**
 * The record of a run whose runner left before its end (a SIGKILL, a second Ctrl+C), after what
 * it left behind is removed. The data of one that had completed is still needed for its products.
 */
export async function recover(dir, { keep }) {
  if (!existsSync(join(dir, FACTS))) return null // killed before it started anything
  const facts = JSON.parse(await readFile(join(dir, FACTS), 'utf8'))
  cleanUp(dir, facts)
  if (!facts.completed) {
    facts.error ??= 'the runner left before the end of the run'
    writeJson(join(dir, FACTS), facts)
    if (!keep) removeData(dir)
  }
  const record = await finish(dir)
  if (!keep) removeData(dir)
  return record
}

/**
 * Prepares one run: `start()` does it and gives its record, `end()` is for a runner that must
 * leave at once.
 * @param {object} o
 * @param {string} o.dir the run's folder, not there yet
 * @param {object} o.facts what every run of the command shares, as the record has it
 * @param {string} o.images the photo folder
 * @param {string[]} o.photos their names
 * @param {string | null} o.memory Docker's memory limit
 * @param {boolean} o.keep keep the server's data folder
 * @param {AbortSignal} o.signal
 */
export function prepareRun({ dir, facts: shared, images, photos, memory, keep, signal }) {
  const data = join(dir, 'data')
  const container = `wsfm-odx-${process.pid}-${Date.now().toString(36)}`
  const network = `${container}-net`
  const facts = {
    ...shared,
    completed: false,
    error: null,
    startedAt: null,
    finishedAt: null,
    container,
    network,
    uuid: null,
    products: null,
  }
  const { mode, environment } = facts
  const save = () => writeJson(join(dir, FACTS), facts)

  const sleep = sleepUntil(signal)

  let base = null
  async function api(path, init) {
    const response = await fetch(base + path, { ...init, signal })
    const body = await response.json()
    if (!response.ok || body?.error) throw new Error(`${path.split('?')[0]}: ${body?.error ?? response.status}`)
    return body
  }

  function startContainer() {
    docker('network', 'create', '--internal', network)
    docker(
      'run',
      '-d',
      ...['--name', container, '--network', network],
      ...(environment.cpuset ? ['--cpuset-cpus', environment.cpuset] : []),
      ...(memory ? ['--memory', memory, '--memory-swap', memory] : []),
      ...(environment.gpu ? ['--gpus', 'all'] : []),
      ...['-v', `${data}:/var/www/data`],
      facts.build.image,
    )
  }

  async function serverInfo() {
    const address = docker(
      ...['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container],
    )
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

  // Started as soon as the container is there: it also removes it if this process is killed.
  async function startSampler() {
    const pid = docker('inspect', '--format', '{{.State.Pid}}', container)
    const cgroup = /^0::(.*)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))[1]
    const file = join(dir, 'samples.jsonl')
    const child = spawn(
      'python3',
      [
        ...['-B', SAMPLER, '--parent', String(process.pid)],
        ...['--container', container, '--network', network, '--image', facts.build.image],
        ...['--cgroup', `/sys/fs/cgroup${cgroup}`, '--data', data, '--out', file],
        ...(mode === 'time' ? ['--sensors-only'] : []),
      ],
      { stdio: ['ignore', 'inherit', 'inherit'], detached: true },
    )
    const ended = new Promise((done) => child.on('close', done))
    const stop = async () => {
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
      await ended
      clearTimeout(timer)
    }
    const ready = async () => {
      for (let i = 0; i < 150 && !text(file).length; i++) await sleep(100)
      if (!text(file).length) throw new Error('the sampler wrote no line')
    }
    return { stop, ready }
  }

  /** Create the task, upload the photos and run it, with its log lines stamped as they are read. */
  async function runTask() {
    const t0 = Date.now()
    const form = new FormData()
    form.set('name', facts.dataset.name)
    form.set('options', JSON.stringify(facts.options))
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

    const lines = createWriteStream(join(dir, 'odx-log.jsonl'))
    const plain = createWriteStream(join(dir, 'odx.log'))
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

  return {
    async start() {
      await mkdir(data, { recursive: true })
      save()
      await readOnce(images)
      let sampler = null
      try {
        signal.throwIfAborted()
        facts.startedAt = new Date().toISOString()
        startContainer()
        sampler = await startSampler()
        await sampler.ready()
        const info = await serverInfo()
        facts.build = {
          ...facts.build,
          engineVersion: `${info.engine ?? ''} ${info.engineVersion ?? ''}`.trim() || null,
          serverVersion: info.version ?? null,
        }
        save()
        await runTask()
        facts.completed = true
      } catch (e) {
        facts.error = e.message
        console.error(`error: ${e.message}`)
      } finally {
        facts.finishedAt = new Date().toISOString()
        await sampler?.stop()
        const oom = spawnSync('docker', ['inspect', '--format', '{{.State.OOMKilled}}', container], {
          encoding: 'utf8',
        })
        if (oom.stdout?.trim() === 'true') facts.error = `out of memory: ${facts.error}`
        cleanUp(dir, facts)
      }
      save()
      if (!facts.completed && !keep) removeData(dir)
      // Products that cannot be read leave the data where it is, for --rebuild.
      const record = await finish(dir)
      if (!keep) removeData(dir)
      return record
    },
    end() {
      cleanUp(dir, facts)
      if (!keep) removeData(dir)
    },
  }
}
