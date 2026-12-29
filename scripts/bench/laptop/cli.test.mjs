// cli.mjs against a laptop played on this computer (fakeWindows.mjs): what the workstation
// brings back and leaves behind when the terminal, a connection or the agent goes.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { fakeLaptop } from './fakeWindows.mjs'

const BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e'
const QUIET = '64a64f24-65b9-4b56-befd-5ec1eaced9b3'

let laptop, out
beforeEach(() => {
  laptop = fakeLaptop()
  laptop.windows({ scheme: QUIET })
  out = join(laptop.top, 'out')
})
afterEach(() => laptop.remove())

const until = async (what) => {
  while (!what()) await new Promise((r) => setTimeout(r, 20))
}

/** `run` with a config, a build and a photo of a few bytes. */
function startRun(...more) {
  laptop.write('../in/photos/a.jpg', 'x')
  laptop.write('../in/build/index.html', 'x')
  laptop.write('../in/build/frozen.json', { commit: 'c' })
  laptop.write('../in/config.json', { name: 'a', images: join(laptop.top, 'in/photos'), stages: 'detect' })
  const of = (name) => join(laptop.top, 'in', name)
  return laptop.cli(
    'run',
    '--config',
    of('config.json'),
    '--build',
    of('build'),
    '--gpu',
    'nvidia',
    '--out',
    out,
    ...more,
  )
}
const going = async (cli) => {
  await until(() => cli.text().includes('== gpu:') || cli.child.exitCode !== null)
  expect(cli.text()).toContain('== gpu:')
}
/** Another computer, whose owner's program has `work` programs at work. */
function shared(work) {
  laptop.write('../local.json', { windows: { mini: { host: 'user@laptop', computer: 'small', busyWith: 'ci.exe' } } })
  const program = (pid, parent) => ({ pid, parent, name: 'ci.exe', commandLine: 'ci.exe' })
  laptop.windows({ processes: [program(5, 1), ...Array.from({ length: work }, (_, k) => program(6 + k, 5))] })
}
const lives = (pid) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}
const interrupt = (cli) => process.kill(-cli.child.pid, 'SIGINT') // the terminal's Ctrl+C: its whole group
const record = (folder = out) => JSON.parse(readFileSync(join(folder, 'records.jsonl'), 'utf8'))
const runs = () => readdirSync(laptop.at('runs'))
/** The laptop as a run found it. */
function untouched() {
  expect(laptop.says('scheme')).toBe(QUIET)
  expect(JSON.parse(laptop.says('tasks') ?? '[]')).toEqual([])
  expect(existsSync(laptop.at('state')) ? readdirSync(laptop.at('state')) : []).toEqual([])
}

describe.skipIf(process.platform === 'win32')('a run from the workstation', () => {
  it('runs the agent from a folder named by its content, and records it', async () => {
    const cli = startRun()
    await going(cli)
    expect(laptop.says('scheme')).toBe(BALANCED)
    laptop.windows({ 'bench-ends': '' })
    expect(await cli.ended, cli.text()).toBe(0)
    const { agent, result, environment } = record()
    expect(result.state).toBe('ok')
    expect(environment).toMatchObject({ powerModeAtEnd: BALANCED, acPowerAtEnd: true, powerChanged: false })
    expect(agent).toMatch(/^[0-9a-f]{16}$/)
    // The one it ran from; the one that was there before is gone.
    expect(readdirSync(laptop.at('agent'))).toEqual([agent])
    expect(runs()).toEqual([])
    untouched()
  })

  it('does not even connect to a computer that is marked as one without GPU runs', async () => {
    laptop.write('../local.json', { noGpuRuns: { other: 'it hangs' } })
    const cli = startRun()
    expect(await cli.ended).toBe(1)
    expect(cli.text()).toContain('it hangs')
    expect(existsSync(laptop.at('runs'))).toBe(false)
    expect(readdirSync(laptop.at('agent'))).toEqual(['test'])
  })

  it('takes no name of the computer or its user for its kind', async () => {
    for (const computer of ['the mini', "user's computer"]) {
      laptop.write('../local.json', { windows: { mini: { host: 'user@laptop', computer } } })
      const cli = startRun('--on', 'mini')
      expect(await cli.ended).toBe(1)
      expect(cli.text()).toContain('"computer" names')
    }
  })

  it("copies nothing while the owner's program has work", async () => {
    shared(1)
    const cli = startRun('--on', 'mini')
    expect(await cli.ended).toBe(1)
    expect(cli.text()).toContain('ci.exe has work')
    expect(['tree', 'builds', 'data', 'runs'].filter((name) => existsSync(laptop.at(name)))).toEqual([])
    expect(existsSync(out)).toBe(false)
    untouched()
  })

  // Only the program itself gets the signal, as from another one that ends it: its copies do not.
  it.each(['tree', 'runs'])('leaves no copy going on and no run when it is ended during the copy of %s', async (to) => {
    laptop.windows({ hang: [`sftp put ${to}`] })
    const cli = startRun()
    await until(() => laptop.says('sftp-waits') || cli.child.exitCode !== null)
    const copying = Number(laptop.says('sftp-waits'))
    expect(lives(copying)).toBe(true)
    process.kill(cli.child.pid, 'SIGTERM')
    expect(await cli.ended).toBe(1)
    expect(cli.text()).toContain('SIGTERM: the run did not begin')
    expect(lives(copying)).toBe(false)
    expect(existsSync(laptop.at('runs')) ? runs() : []).toEqual([])
    expect(existsSync(out)).toBe(false)
    untouched()
  })

  it('is ended by Ctrl+C, and collected although it comes again', async () => {
    const cli = startRun()
    await going(cli)
    laptop.windows({ hang: ['sftp get'] })
    interrupt(cli)
    await until(() => existsSync(laptop.at('runs', runs()[0], 'cancel')) || cli.child.exitCode !== null)
    interrupt(cli) // while the run is being cancelled
    await until(() => laptop.says('sftp-waits') !== null || cli.child.exitCode !== null)
    interrupt(cli) // while its files come back
    laptop.windows({ hang: [] })
    expect(await cli.ended, cli.text()).toBe(1)
    expect(record().result).toMatchObject({ state: 'crash', reason: 'cancelled from the workstation' })
    expect(runs()).toEqual([])
    untouched()
  })

  it('collects what there is when the agent was killed, and removes the run', async () => {
    const cli = startRun()
    await going(cli)
    process.kill(Number(laptop.says('agent-pid')), 'SIGKILL')
    const long = new Date(Date.now() - 60_000)
    utimesSync(laptop.at('runs', runs()[0], 'agent.alive'), long, long)
    expect(await cli.ended, cli.text()).toBe(1)
    expect(record()).toMatchObject({
      result: { state: 'crash', reason: 'the agent on the laptop ended without a result' },
      environment: { gpu: 'nvidia', gpuMaxTempC: 40 },
    })
    expect(readFileSync(join(out, 'console.log'), 'utf8')).toContain('== gpu:')
    expect(runs()).toEqual([])
    untouched()
  })

  it('names a run it could not collect, which "collect" brings back and "clean" does not delete', async () => {
    const cli = startRun()
    await going(cli)
    laptop.windows({ 'fail': ['sftp get'], 'bench-ends': '' })
    expect(await cli.ended).toBe(1)
    const [id] = runs()
    expect(cli.text()).toContain(`C:\\websfm-bench\\runs\\${id}`)
    untouched()

    const refused = laptop.cli('clean')
    expect(await refused.ended).toBe(1)
    expect(refused.text()).toContain(id)
    expect(runs()).toEqual([id])

    laptop.windows({ fail: [] })
    const later = join(laptop.top, 'later')
    const collected = laptop.cli('collect', id, '--out', later)
    expect(await collected.ended, collected.text()).toBe(0)
    expect(record(later).result.state).toBe('ok')
    expect(runs()).toEqual([])
    const missing = laptop.cli('collect', id, '--out', join(laptop.top, 'none'))
    expect(await missing.ended).toBe(1)
    untouched()
  })

  it('is stopped when the connection that keeps the lock ends during a copy', async () => {
    // The agent is sent before there is a lock, the tree after it.
    laptop.windows({ hang: ['sftp put tree'] })
    const cli = startRun()
    await until(() => laptop.says('sftp-waits') !== null)
    process.kill(JSON.parse(laptop.read('state/run.lock')).pid, 'SIGKILL')
    expect(await cli.ended).toBe(1)
    expect(cli.text()).toContain("the connection that keeps the laptop's lock ended")
    expect(laptop.says('agent-pid')).toBeNull()
  })
})

describe.skipIf(process.platform === 'win32')('repair and clean', () => {
  it('end with 1 when something is left', async () => {
    expect(await laptop.cli('repair').ended).toBe(0)
    laptop.windows({ fail: ['Win32_Process'] })
    expect(await laptop.cli('repair').ended).toBe(1)
    expect(await laptop.cli('clean').ended).toBe(1)
    laptop.windows({ fail: ['cmd.exe'] })
    expect(await laptop.cli('clean').ended).toBe(1)
    expect(existsSync(laptop.root)).toBe(true)
  })

  it('clean removes a run that was not collected only by --force', async () => {
    laptop.write('runs/1/done.json', {})
    expect(await laptop.cli('clean').ended).toBe(1)
    expect(existsSync(laptop.at('runs/1/done.json'))).toBe(true)
    expect(await laptop.cli('clean', '--force').ended).toBe(0)
    expect(existsSync(laptop.root)).toBe(false)
  })

  it("clean leaves the bench's own Node and Chrome, which it runs on", async () => {
    for (const file of ['node/node.exe', 'chrome/chrome.exe', 'data/a/b.jpg', 'npmrc']) laptop.write(file, 'x')
    const cli = laptop.cli('clean')
    expect(await cli.ended, cli.text()).toBe(0)
    expect(readdirSync(laptop.root).sort()).toEqual(['chrome', 'node'])
  })
})
