// What the laptop's agent asks of Windows, played from files so that the agent's own code runs
// in the tests on Linux: powercfg, taskkill, PowerShell, nvidia-smi and npm. `fakeLaptop` makes
// a bench folder with the agent in it and these programs first on its PATH.
//   node fakeWindows.mjs <program> <arguments>     in the state folder $FAKE_WINDOWS

import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerOf } from './ssh.mjs'

const PROGRAMS = ['powercfg.exe', 'taskkill.exe', 'powershell.exe', 'nvidia-smi', 'npm']

export function fakeLaptop() {
  const root = mkdtempSync(join(tmpdir(), 'websfm-laptop-'))
  const [bin, state] = [join(root, 'fake', 'bin'), join(root, 'fake', 'state')]
  mkdirSync(bin, { recursive: true })
  mkdirSync(state)
  cpSync(join(import.meta.dirname, 'agent'), join(root, 'agent'), { recursive: true })
  for (const program of PROGRAMS) {
    const file = join(bin, program)
    writeFileSync(file, `#!/bin/sh\nexec '${process.execPath}' '${import.meta.filename}' ${program} "$@"\n`)
    chmodSync(file, 0o755)
  }
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_WINDOWS: state }
  const at = (...parts) => join(root, ...parts)
  const write = (name, text) => {
    mkdirSync(join(at(name), '..'), { recursive: true })
    writeFileSync(at(name), typeof text === 'string' ? text : JSON.stringify(text))
  }
  const read = (name) => (existsSync(at(name)) ? readFileSync(at(name), 'utf8') : null)
  return {
    root,
    at,
    write,
    read,
    /** Set what Windows says: scheme, tasks, processes, ac, and `fail`, the calls that do not work. */
    windows: (values) => {
      for (const [k, v] of Object.entries(values)) write(`fake/state/${k}`, v)
    },
    calls: () => (read('fake/state/calls') ?? '').split('\n').filter(Boolean),
    /** One command of ctl.mjs → its answer. */
    ctl: (...words) =>
      new Promise((done) => {
        const child = execFile(process.execPath, [at('agent/ctl.mjs'), ...words], { env }, (_, out) =>
          done(answerOf(out)),
        )
        child.stdin.end()
      }),
    /** A program of the agent folder that goes on beside the test. */
    start: (file, ...words) => spawn(process.execPath, [at('agent', file), ...words], { env, stdio: 'pipe' }),
    remove: () => rmSync(root, { recursive: true, force: true }),
  }
}

function play(program, args) {
  const file = (name) => join(process.env.FAKE_WINDOWS, name)
  const get = (name, otherwise) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : otherwise)
  const list = (name) => JSON.parse(get(name, '[]'))
  const put = (name, value) => writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value))
  const script = program === 'powershell.exe' ? Buffer.from(args.at(-1), 'base64').toString('utf16le') : args.join(' ')
  appendFileSync(file('calls'), `${program} ${script}\n`)
  if (list('fail').some((text) => `${program} ${script}`.includes(text))) return 1

  if (program === 'npm') put('npm-temp', `${process.env.TEMP} ${process.env.TMP}`)
  else if (program === 'nvidia-smi') console.log('        GPU Target Temperature Specification           : 87 C')
  else if (program === 'powercfg.exe') {
    if (args[0] === '/setactive') put('scheme', args[1])
    else console.log(`GUID: ${get('scheme')}  (x)`)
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
  } else if (script.includes('Win32_Process')) {
    const names = [...script.matchAll(/Name=''([\w.]+)''/g)].map((m) => m[1])
    console.log(JSON.stringify(list('processes').filter((p) => names.includes(p.name))))
  } else if (script.includes('Unregister-ScheduledTask'))
    put(
      'tasks',
      list('tasks').filter((t) => !script.includes(`'${t.name}'`)),
    )
  else if (script.includes('Get-ScheduledTask')) console.log(JSON.stringify(list('tasks')))
  else if (script.includes('PowerLineStatus')) console.log(get('ac', 'Online'))
  else if (script.includes('Get-Command python')) console.log(execFileSync('which', ['python3'], { encoding: 'utf8' }))
  else throw new Error(`not played: ${program} ${script}`)
  return 0
}

if (process.argv[1] === import.meta.filename) process.exitCode = play(process.argv[2], process.argv.slice(3))
