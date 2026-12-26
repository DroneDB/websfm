// The laptop over SSH: one command, the agent's commands, manifests of its folders and
// copies by SFTP. The key must be in ssh-agent: nothing here asks for a passphrase.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repo } from '../lib/paths.mjs'
import { onLaptop, remoteCommand } from './job.mjs'

const OPTIONS = ['BatchMode=yes', 'ConnectTimeout=10', 'ServerAliveInterval=5', 'ServerAliveCountMax=6'].flatMap(
  (o) => ['-o', o],
)

/** user@host from $WEBSFM_LAPTOP, or "laptop": { "host" } in scripts/bench/paths.local.json. */
export function laptopHost() {
  const local = join(repo, 'scripts/bench/paths.local.json')
  const host =
    process.env.WEBSFM_LAPTOP ?? (existsSync(local) ? JSON.parse(readFileSync(local, 'utf8')).laptop?.host : null)
  if (!host || host.startsWith('-'))
    throw new Error('no laptop: set $WEBSFM_LAPTOP or "laptop": { "host": "user@host" } in paths.local.json')
  return host
}

/** A child process to its end. → { code, stdout, stderr } */
function run(exe, argv, input) {
  return new Promise((done, fail) => {
    const child = spawn(exe, argv, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out = [],
      err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    child.on('error', fail)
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

const ctlWords = (command, argument) => ['node', onLaptop('agent', 'ctl.mjs'), command, ...(argument ? [argument] : [])]

/** One command of agent/ctl.mjs. */
export async function ctl(host, command, argument, input) {
  const words = remoteCommand(ctlWords(command, argument))
  return checked(await run('ssh', [...OPTIONS, host, words], input), command)
}

/**
 * `watch`: the run's console streams to `onText` while a line every `everyMs` tells the
 * laptop that this end is there. → { child, ended: the exit code }
 */
export function watch(host, id, onText, everyMs = 5000) {
  const words = remoteCommand(ctlWords('watch', id))
  const child = spawn('ssh', [...OPTIONS, host, words], { stdio: ['pipe', 'pipe', 'inherit'] })
  child.stdin.on('error', () => {})
  child.stdin.write('\n')
  const beat = setInterval(() => child.stdin.write('\n'), everyMs)
  child.stdout.setEncoding('utf8')
  // By whole lines, without the line of the command's answer.
  let rest = ''
  child.stdout.on('data', (text) => {
    const lines = (rest + text).split('\n')
    rest = lines.pop()
    for (const line of lines) if (!line.startsWith('@@ ')) onText(`${line}\n`)
  })
  const ended = new Promise((done) => {
    child.on('error', () => done(255))
    child.on('close', (code) => {
      clearInterval(beat)
      done(code ?? 255)
    })
  })
  return { child, ended }
}

/**
 * The manifests (agent/manifest.mjs) of folders on the laptop, by key. The code goes to
 * Node's standard input, so this works before anything has been copied there.
 * @param {Record<string, { dir: string, skip?: string[] }>} folders
 */
export async function remoteManifests(host, folders) {
  const code = readFileSync(join(import.meta.dirname, 'agent', 'manifest.mjs'), 'utf8')
  const call = Object.entries(folders).map(
    ([key, f]) =>
      `out[${JSON.stringify(key)}] = await manifest(${JSON.stringify(f.dir)}, ${JSON.stringify(f.skip ?? [])})`,
  )
  const script = [code, 'const out = {}', ...call, "console.log('@@ ' + JSON.stringify(out))"].join('\n')
  const words = remoteCommand(['node', '--input-type=module', '-'])
  return checked(await run('ssh', [...OPTIONS, host, words], script), 'the manifest')
}

export async function sftp(host, lines) {
  const result = await run('sftp', ['-q', ...OPTIONS, '-b', '-', host], lines.join('\n') + '\n')
  if (result.code !== 0) throw new Error(`the copy failed (${result.code}): ${result.stderr.trim().slice(-600)}`)
}
