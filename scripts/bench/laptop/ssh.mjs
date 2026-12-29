// The laptop over SSH: one command, the agent's commands, manifests of its folders and
// copies by SFTP. The key must be in ssh-agent: nothing here asks for a passphrase.
//
// `laptop` is { host, agent: the name of the agent's folder there, detached, signal }. A
// detached command is not in this terminal's process group, so Ctrl+C does not cut it; an
// aborted `signal` ends the command that runs and lets no other begin.

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { local } from '../lib/paths.mjs'
import { onLaptop, remoteCommand } from './job.mjs'

const OPTIONS = ['BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=5', 'ServerAliveCountMax=6'].flatMap(
  (o) => ['-o', o],
)

// How often a connection that stays tells the laptop that this end is there.
const BEAT_MS = 5000

/**
 * The Windows computer the commands go to: `name` in "windows" of scripts/bench/paths.local.json,
 * else user@host from $WEBSFM_LAPTOP or "laptop" there. → { host, computer: its kind, for the
 * record, node: the program there, busyWith: the owner's program whose own programs are work
 * that no run may begin beside (null: none) }
 */
export function laptopHost(name) {
  const chosen = name ? local.windows?.[name] : { ...local.laptop, ...hostOf(process.env.WEBSFM_LAPTOP) }
  if (name && !chosen)
    throw new Error(`--on is one of ${Object.keys(local.windows ?? {}).join(', ') || '(none given)'}`)
  const { host, computer = 'laptop', portable = false, busyWith = null, ...unknown } = chosen
  // A limit that is misspelt would be none.
  if (Object.keys(unknown).length) throw new Error(`not a setting of a computer: ${Object.keys(unknown).join(', ')}`)
  if (!host || host.startsWith('-'))
    throw new Error('no laptop: set $WEBSFM_LAPTOP or "laptop": { "host": "user@host" } in paths.local.json')
  // The record says what kind of computer it was, never which.
  const names = [name, ...host.split('@')].filter(Boolean).map((n) => n.toLowerCase())
  if (names.some((n) => chosen.computer?.toLowerCase().includes(n)))
    throw new Error(`"computer" names the computer or its user: say what kind it is`)
  return { host, computer, busyWith, node: portable ? onLaptop('node', 'node.exe') : 'node' }
}
const hostOf = (host) => (host ? { host } : {})

/** A child process to its end. → { code, stdout, stderr } */
function run({ detached = false, signal }, exe, argv, input) {
  return new Promise((done, fail) => {
    const child = spawn(exe, argv, { stdio: ['pipe', 'pipe', 'pipe'], detached, signal })
    const out = [],
      err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', (e) => fail(signal?.aborted ? signal.reason : e))
    child.on('close', (code) =>
      done({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }),
    )
    child.stdin.on('error', () => {}) // the far end closed first: its exit code says so
    child.stdin.end(input)
  })
}

/** The answer in what an agent command printed: its last `@@ ` line. */
export function answerOf(stdout) {
  const line = stdout.split(/\r?\n/).findLast((l) => l.startsWith('@@ '))
  return line ? JSON.parse(line.slice(3)) : null
}

function checked(result, what) {
  const answer = answerOf(result.stdout)
  if (answer?.error) throw new Error(`${what} on the laptop: ${answer.error}`)
  if (result.code !== 0 || answer === null)
    throw new Error(`${what} on the laptop failed (${result.code}): ${result.stderr.trim().slice(-600)}`)
  return answer
}

const ctlWords = (laptop, command, argument) =>
  remoteCommand([
    laptop.node ?? 'node',
    onLaptop('agent', laptop.agent, 'ctl.mjs'),
    command,
    ...(argument ? [argument] : []),
  ])

/** One command of agent/ctl.mjs. */
export async function ctl(laptop, command, argument, input) {
  const words = ctlWords(laptop, command, argument)
  return checked(await run(laptop, 'ssh', [...OPTIONS, laptop.host, words], input), command)
}

/**
 * A command of agent/ctl.mjs that stays connected, told every few seconds that this end is
 * there. → { child, ended: the exit code }
 */
function connected(laptop, command, id, onText, options = {}) {
  const words = ctlWords(laptop, command, id)
  const child = spawn('ssh', [...OPTIONS, laptop.host, words], { stdio: ['pipe', 'pipe', 'inherit'], ...options })
  child.stdin.on('error', () => {})
  child.stdin.write('\n')
  const beat = setInterval(() => child.stdin.write('\n'), BEAT_MS)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', onText)
  const ended = new Promise((done) => {
    child.on('error', () => done(255))
    child.on('close', (code) => {
      clearInterval(beat)
      done(code ?? 255)
    })
  })
  return { child, ended }
}

/** `watch`: the run's console streams to `onText`. → { child, ended: the exit code } */
export function watch(laptop, id, onText) {
  // By whole lines, without the line of the command's answer.
  let rest = ''
  return connected(laptop, 'watch', id, (text) => {
    const lines = (rest + text).split('\n')
    rest = lines.pop()
    for (const line of lines) if (!line.startsWith('@@ ')) onText(`${line}\n`)
  })
}

/**
 * `hold`: take the laptop's lock for run `id` and keep it, or throw when another run has it.
 * The laptop frees it when this process ends, however it ends.
 * → { free: gives it back, lost: resolves to the exit code when the connection ends }
 */
export async function hold(laptop, id) {
  let text = ''
  let answered
  const answer = new Promise((done) => (answered = done))
  // In a session of its own: Ctrl+C here must not cut it before the run is cancelled.
  const { child, ended } = connected(
    laptop,
    'hold',
    id,
    (more) => {
      text += more
      if (/^@@ .*\n/m.test(text)) answered()
    },
    { detached: true },
  )
  const code = await Promise.race([answer, ended])
  checked({ code: code ?? 0, stdout: text, stderr: '' }, 'the lock')
  return {
    lost: ended,
    async free() {
      child.stdin.end()
      if ((await ended) !== 0) throw new Error('the lock of the laptop was not given back: "state" shows it')
    },
  }
}

/**
 * The manifests (agent/manifest.mjs) of folders on the laptop, by key. The code goes to
 * Node's standard input, so this works before anything has been copied there.
 * @param {Record<string, { dir: string, skip?: string[] }>} folders
 */
export async function remoteManifests(laptop, folders) {
  const code = readFileSync(join(import.meta.dirname, 'agent', 'manifest.mjs'), 'utf8')
  const call = Object.entries(folders).map(
    ([key, f]) =>
      `out[${JSON.stringify(key)}] = await manifest(${JSON.stringify(f.dir)}, ${JSON.stringify(f.skip ?? [])})`,
  )
  const script = [code, 'const out = {}', ...call, "console.log('@@ ' + JSON.stringify(out))"].join('\n')
  const words = remoteCommand([laptop.node ?? 'node', '--input-type=module', '-'])
  return checked(await run(laptop, 'ssh', [...OPTIONS, laptop.host, words], script), 'the manifest')
}

export async function sftp(laptop, lines) {
  const result = await run(laptop, 'sftp', ['-q', ...OPTIONS, '-b', '-', laptop.host], lines.join('\n') + '\n')
  if (result.code !== 0) throw new Error(`the copy failed (${result.code}): ${result.stderr.trim().slice(-600)}`)
}
