// A laptop played on this computer, so that the code of both ends runs in the tests: `ssh` and
// `sftp` that reach a folder instead of C:\websfm-bench, and what the agent asks of Windows
// (powercfg, taskkill, PowerShell, nvidia-smi, npm, Python), answered from files.
//   node fakeWindows.mjs <program> <arguments>     in the state folder $FAKE_WINDOWS
//   node --import fakeWindows.mjs <program of the agent folder>     which gets the answers of
//   Windows in its own process: a run asks some forty times, and starting Node for each took
//   most of a test's time.

import childProcess, { execFile, execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { answerOf } from './ssh.mjs'

const PROGRAMS = [
  'powercfg.exe',
  'taskkill.exe',
  'powershell.exe',
  'cmd.exe',
  'nvidia-smi',
  'npm',
  'ssh',
  'sftp',
  'python',
]
const CLI = join(import.meta.dirname, 'cli.mjs')
// Before a program of the agent folder: Windows is played for it.
const ON_WINDOWS = ['--import', import.meta.filename]

/**
 * Loaded into a program of the agent that `start` runs: the calls of node:fs named in
 * $FAKE_FS fail, [{ call, file: part of the path, from: the first call that fails, times }], and
 * $FAKE_ERROR (`throw` or `reject`) gives the agent an error that no step catches.
 */
const TROUBLE = `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
for (const rule of JSON.parse(process.env.FAKE_FS ?? '[]')) {
  const real = fs[rule.call]
  let n = 0
  fs[rule.call] = (path, ...rest) => {
    if (String(path).includes(rule.file) && ++n >= rule.from && n < rule.from + (rule.times ?? Infinity))
      throw Object.assign(new Error('EPERM: played, ' + rule.call), { code: 'EPERM' })
    return real(path, ...rest)
  }
}
syncBuiltinESMExports()
if (process.env.FAKE_ERROR && process.argv[1]?.endsWith('agent.mjs'))
  setTimeout(() => {
    if (process.env.FAKE_ERROR === 'throw') throw new Error('played')
    Promise.reject(new Error('played'))
  }, 1500).unref()
`

export function fakeLaptop() {
  const top = mkdtempSync(join(tmpdir(), 'websfm-laptop-'))
  const root = join(top, 'websfm-bench')
  const [bin, state] = [join(top, 'bin'), join(top, 'state')]
  for (const folder of [root, bin, state]) mkdirSync(folder)
  cpSync(join(import.meta.dirname, 'agent'), join(root, 'agent', 'test'), { recursive: true })
  for (const program of PROGRAMS) {
    const file = join(bin, program)
    writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${import.meta.filename}' ${program} "$@"\n`)
    chmodSync(file, 0o755)
  }
  writeFileSync(join(top, 'trouble.mjs'), TROUBLE)
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_WINDOWS: state,
    FAKE_ROOT: root,
    WEBSFM_LAPTOP: 'user@laptop',
    WEBSFM_BENCH_LOCAL: join(top, 'local.json'),
  }
  const at = (...parts) => join(root, ...parts)
  const write = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text))
  }
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null)
  return {
    top,
    root,
    at,
    write: (name, text) => write(at(name), text),
    read: (name) => read(at(name)),
    /** Set what Windows says: scheme, tasks, processes, ac, and `fail` and `hang`, the calls that do. */
    windows: (values) => {
      for (const [k, v] of Object.entries(values)) write(join(state, k), v)
    },
    says: (name) => read(join(state, name)),
    calls: () => (read(join(state, 'calls')) ?? '').split('\n').filter(Boolean),
    /** One command of ctl.mjs → its answer. */
    ctl: (...words) =>
      new Promise((done) => {
        const child = execFile(
          process.execPath,
          [...ON_WINDOWS, at('agent/test/ctl.mjs'), ...words],
          { env },
          (_, out) => done(answerOf(out)),
        )
        child.stdin.end()
      }),
    /** A program of the agent folder that goes on beside the test, with `trouble` in its environment. */
    start: (file, words, trouble = {}) =>
      spawn(process.execPath, [...ON_WINDOWS, '--import', join(top, 'trouble.mjs'), at('agent/test', file), ...words], {
        env: { ...env, ...trouble },
        stdio: 'pipe',
      }),
    /** cli.mjs in a process group of its own, as a terminal starts it. → { child, text(), ended: the exit code } */
    cli: (...words) => {
      const child = spawn(process.execPath, [CLI, ...words], { env, stdio: 'pipe', detached: true })
      let text = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (text += d))
      return { child, text: () => text, ended: new Promise((done) => child.on('close', done)) }
    },
    remove: () => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

// ── the programs ──

const ROOT_THERE = 'C:\\websfm-bench'
/** A path of the laptop, as the fake one has it. */
const here = (path) =>
  path
    .replace(/^\/C:\//, 'C:\\')
    .replaceAll('\\', '/')
    .replace(ROOT_THERE.replaceAll('\\', '/'), process.env.FAKE_ROOT)

// The bench of a run: it names its GPU, writes a result and goes on until the test ends it.
const BENCH = `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
console.log('== gpu: nvidia ampere')
const end = join(process.env.FAKE_WINDOWS, 'bench-ends')
setInterval(() => {
  if (!existsSync(process.env.FAKE_WINDOWS)) process.exit(1) // the test is over
  if (!existsSync(end)) return
  writeFileSync(join(process.argv[3], '..', 'run.json'), JSON.stringify({ stages: {} }))
  process.exit(0)
}, 50)
`

/**
 * `ssh host "node C:\\websfm-bench\\… …"`: the same program on this computer, in this process.
 * What must outlive a Ctrl+C of the workstation is started in a process group of its own there.
 */
async function playSsh(words) {
  if (words.includes('--input-type')) {
    const text = readFileSync(0, 'utf8').replace(/"C:\\\\websfm-bench[^"]*"/g, (path) =>
      JSON.stringify(here(JSON.parse(path))),
    )
    await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`)
    return 0
  }
  const [program, ...rest] = words.split(' ').slice(1).map(here)
  process.argv = [process.execPath, program, ...rest]
  answerHere()
  await import(pathToFileURL(program))
  return process.exitCode
}

async function playSftp() {
  const unquoted = (line) => [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'))
  for (const line of readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const [from, to] = unquoted(line)
    const verb = line.split(' ')[0]
    if (get('fail', '').includes(`sftp ${verb}`)) return 1
    // `sftp put`, or `sftp put tree`: only what goes to that folder.
    const held = () => {
      const [found, folder] = new RegExp(`sftp ${verb}(?: (\\w+))?`).exec(get('hang', '')) ?? []
      return !!found && (!folder || to.includes(`/${folder}/`))
    }
    if (held()) {
      writeFileSync(file('sftp-waits'), String(process.pid))
      while (held()) await new Promise((r) => setTimeout(r, 20))
    }
    if (verb === '-mkdir') mkdirSync(here(from), { recursive: true })
    else if (verb === 'put') copyFileSync(from, here(to))
    else copyFileSync(here(from), to)
  }
  return 0
}

/** The sampler: a line, and then nothing until it is told to stop. */
async function playSampler(args) {
  const value = (name) => args[args.indexOf(name) + 1]
  writeFileSync(value('--out'), JSON.stringify({ t: Date.now(), throttle: 1, gpuTempC: 40 }) + '\n')
  while (existsSync(value('--out')) && !existsSync(value('--stop-file'))) await new Promise((r) => setTimeout(r, 20))
  return 0
}

const file = (name) => join(process.env.FAKE_WINDOWS, name)
const get = (name, otherwise) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : otherwise)
const list = (name) => JSON.parse(get(name, '[]'))
const put = (name, value) => writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value))

/** What a program of Windows was asked: its name and its script or arguments. */
const asked = (program, args) =>
  `${program} ${program === 'powershell.exe' ? Buffer.from(args.at(-1), 'base64').toString('utf16le') : args.join(' ')}`
const hangs = (program, args) => list('hang').some((text) => asked(program, args).includes(text))
const note = (question) => appendFileSync(file('calls'), `${question}\n`)

/** A program of Windows. → what it prints, or null when it fails */
function answer(program, args) {
  const question = asked(program, args)
  note(question)
  if (list('fail').some((text) => question.includes(text))) return null

  if (program === 'npm') {
    put('npm-temp', `${process.env.TEMP} ${process.env.TMP}`)
    mkdirSync('node_modules', { recursive: true })
    mkdirSync('scripts/bench/websfm', { recursive: true })
    writeFileSync('scripts/bench/websfm/run-bench.mjs', BENCH)
  } else if (program === 'cmd.exe') rmSync(args.at(-1), { recursive: true, force: true })
  else if (program === 'nvidia-smi') return '        GPU Target Temperature Specification           : 87 C'
  else if (program === 'powercfg.exe') {
    if (args[0] !== '/setactive') return `GUID: ${get('scheme')}  (x)`
    put('scheme', args[1])
  } else if (program === 'taskkill.exe') {
    const pid = Number(args.at(-1))
    const all = list('processes')
    // One that is not in the list is a real child of the agent.
    if (!all.some((p) => p.pid === pid)) process.kill(pid, 'SIGKILL')
    const gone = new Set([pid])
    for (const p of all) if (gone.has(p.parent)) gone.add(p.pid)
    put(
      'processes',
      all.filter((p) => !gone.has(p.pid)),
    )
  } else if (question.includes('ParentProcessId=')) {
    const parents = [...question.matchAll(/ParentProcessId=(\d+)/g)].map((m) => Number(m[1]))
    return String(list('processes').filter((p) => parents.includes(p.parent)).length)
  } else if (question.includes('Win32_Process')) {
    const names = [...question.matchAll(/Name=''([\w.]+)''/g)].map((m) => m[1])
    return JSON.stringify(list('processes').filter((p) => names.includes(p.name)))
  } else if (question.includes(' Register-ScheduledTask')) {
    const [, name] = /Start-ScheduledTask -TaskName '([^']*)'/.exec(question)
    const words = [...question.match(/-Argument '([^']*)'/)[1].matchAll(/"([^"]*)"/g)].map((m) => m[1])
    const child = spawn(words[0], [...ON_WINDOWS, ...words.slice(1)], { detached: true, stdio: 'ignore' })
    child.unref()
    put('tasks', [...list('tasks'), { name, state: 'Running' }])
    put('agent-pid', String(child.pid))
  } else if (question.includes('Unregister-ScheduledTask'))
    put(
      'tasks',
      list('tasks').filter((t) => !question.includes(`'${t.name}'`)),
    )
  else if (question.includes('Get-ScheduledTask')) return JSON.stringify(list('tasks'))
  else if (question.includes('PowerLineStatus')) return get('ac', 'Online')
  else if (question.includes('Get-Command python')) return execFileSync('which', ['python'], { encoding: 'utf8' })
  else if (question.includes('chrome.exe')) return '1.0'
  else if (question.includes('Win32_VideoController')) return '[]'
  else throw new Error(`not played: ${question}`)
  return ''
}

/** The answers of Windows for the program in this process, which asks with execFileSync. */
function answerHere() {
  const start = childProcess.execFileSync
  childProcess.execFileSync = (program, args, options) => {
    // One that hangs is a process, for the time limit that ends it.
    if (!PROGRAMS.includes(program) || hangs(program, args)) return start(program, args, options)
    const text = answer(program, args)
    if (text === null) throw new Error(`Command failed: ${program}`)
    return `${text}\n`
  }
  syncBuiltinESMExports()
}

/** A program started as a process. → its exit code */
async function play(program, args) {
  if (program === 'ssh' && args.includes('-G')) {
    console.log('hostname 127.0.0.9') // every name is this one
    return 0
  }
  if (program === 'ssh') return playSsh(args.at(-1))
  if (program === 'sftp') return playSftp()
  if (program === 'python') return playSampler(args)
  if (hangs(program, args)) {
    note(asked(program, args))
    await new Promise((r) => setTimeout(r, 60_000))
    return 1
  }
  const text = answer(program, args)
  if (text) console.log(text)
  return text === null ? 1 : 0
}

if (process.argv[1] === import.meta.filename) process.exitCode = await play(process.argv[2], process.argv.slice(3))
else if (process.env.FAKE_WINDOWS) answerHere()
