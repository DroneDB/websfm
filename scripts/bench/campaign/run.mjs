// One run of the bench on this computer: the photos read once, a new browser profile, the
// sampler beside it, and the profile deleted afterwards. The bench is used through its
// command line and the files it writes.

import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { inputArgs } from '../inputs/inputs.mjs'
import { repo } from '../lib/paths.mjs'
import { parseLines } from './records.mjs'

const SAMPLER = join(dirname(fileURLToPath(import.meta.url)), 'sampler.py')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const systemClock = { now: () => Date.now(), sleep }

/** The sensors before a run: load, pressure, temperatures and who used the GPU in 10 s. */
export const systemSensors = {
  async read() {
    const { stdout } = await promisify(execFile)('python3', [SAMPLER, '--probe'])
    return JSON.parse(stdout)
  },
}

/**
 * Read a file, or every file under a folder, once: no run pays for the first read of its
 * photos, or of the frozen input it opens.
 */
export async function readOnce(path) {
  const buffer = Buffer.alloc(8 * 2 ** 20)
  const names = (await stat(path)).isDirectory() ? await readdir(path, { recursive: true }) : ['']
  for (const name of names) {
    const at = join(path, name)
    if (!(await stat(at)).isFile()) continue
    const file = await open(at)
    try {
      while ((await file.read(buffer, 0, buffer.length, null)).bytesRead);
    } finally {
      await file.close()
    }
  }
}

/** The processes of the browser of one profile: only a browser this run started has it. */
export function pidsOfProfile(profile) {
  const argument = `--user-data-dir=${profile}`
  return readdirSync('/proc')
    .filter((d) => /^\d+$/.test(d))
    .filter((pid) => {
      try {
        const words = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split(/[\0 ]/)
        return words.includes(argument)
      } catch {
        return false
      }
    })
    .map(Number)
}

const signalPid = (pid, signal) => {
  try {
    process.kill(pid, signal)
  } catch {
    /* it has ended */
  }
}

/** A child of this process in its own process group, and the promise of its end. */
function start(children, exe, argv, options) {
  const child = spawn(exe, argv, { cwd: repo, detached: true, ...options })
  const ended = new Promise((done) => {
    child.on('error', (e) => done({ exit: 1, signal: null, error: e.message }))
    child.on('close', (exit, signal) => done({ exit, signal }))
  })
  const entry = { ended, kill: (signal) => child.pid && signalPid(-child.pid, signal) }
  children.add(entry)
  ended.then(() => children.delete(entry))
  return entry
}

/** Ask a child to end; kill it and its group when it has not after `ms`. */
async function stop(child, ms) {
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  await child.ended
  clearTimeout(timer)
}

/** Delete the profiles that a killed campaign left in its folder. */
export async function removeProfiles(dir) {
  const runs = join(dir, 'runs')
  if (!existsSync(runs)) return
  for (const name of await readdir(runs)) await rm(join(runs, name, 'profile'), { recursive: true, force: true })
}

const variantArgs = (variants, name) => ['--photoVariant', JSON.stringify(variants.find((v) => v.name === name))]

/**
 * The `execute` of a campaign: runs under <dir>/runs/.
 * @param {object} o
 * @param {object} o.plan
 * @param {string} o.dir the campaign folder
 * @param {string} o.images the photo folder of the bench config
 * @param {object | null} [o.input] the frozen input the runs open (../inputs/inputs.mjs)
 * @param {Set<object>} o.children the processes that run now, for a signal handler
 */
export function createExecutor({ plan, dir, images, input = null, children }) {
  return async (run) => {
    const side = plan[run.side.toLowerCase()]
    const runs = join(dir, 'runs')
    await mkdir(runs, { recursive: true })
    const name = `${String((await readdir(runs)).length + 1).padStart(3, '0')}-${run.side}`
    const folder = join(runs, name)
    await mkdir(folder)
    const profile = join(folder, 'profile')
    const samplesFile = join(folder, 'samples.jsonl')
    // A run from a frozen input reads that, not the photo folder.
    await readOnce(input ? input.file : images)

    let sampler = null
    const log = openSync(join(folder, 'console.log'), 'a')
    try {
      if (plan.mode !== 'quality') {
        const light = plan.mode === 'time' ? ['--sensors-only'] : []
        sampler = start(children, 'python3', [SAMPLER, '--profile', profile, '--out', samplesFile, ...light], {
          stdio: ['ignore', log, log],
        })
        for (let i = 0; i < 50 && !(existsSync(samplesFile) && readFileSync(samplesFile).length); i++) await sleep(100)
      }
      const startedAtMs = Date.now()
      const bench = start(
        children,
        process.execPath,
        [
          plan.driver,
          ...['--config', plan.config, '--build', side.build],
          ...['--out', join(folder, 'run'), '--profile', profile],
          ...['--followApp', String(plan.followApp)],
          ...side.args,
          ...(input ? inputArgs(input) : []),
          ...(run.variant ? variantArgs(plan.variants, run.variant) : []),
        ],
        { stdio: ['ignore', log, log], env: { ...process.env, ...side.env } },
      )
      const { exit, signal, error } = await bench.ended
      const finishedAtMs = Date.now()
      // Stopped before its file is read: its last line holds the final counters.
      if (sampler) await stop(sampler, 10_000)
      sampler = null
      const text = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
      let result = null
      try {
        result = JSON.parse(text(join(folder, 'run.json')))
      } catch {
        /* the run ended before it wrote one */
      }
      return {
        folder: `runs/${name}`,
        exit,
        signal,
        result,
        samples: parseLines(text(samplesFile)),
        logTail: exit === 0 ? '' : (error ?? text(join(folder, 'console.log')).trim().slice(-500)),
        startedAtMs,
        finishedAtMs,
      }
    } finally {
      if (sampler) await stop(sampler, 10_000)
      closeSync(log)
      // A browser that outlived the bench would hold its profile and the GPU.
      for (const pid of pidsOfProfile(profile)) signalPid(pid, 'SIGKILL')
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
}
