// The laptop's side of a run, its own code with a Windows played from files (fakeWindows.mjs):
// what a run that failed leaves behind, whose laptop it is, and what the agent says of a run.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { once } from 'node:events'
import { existsSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { fakeLaptop } from './fakeWindows.mjs'

const BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e'
const QUIET = '64a64f24-65b9-4b56-befd-5ec1eaced9b3'
const LOCK = 'state/run.lock'

let laptop
beforeEach(() => {
  laptop = fakeLaptop()
  laptop.windows({ scheme: BALANCED })
})
afterEach(() => laptop.remove())

const scheme = () => laptop.says('scheme')
const browser = (pid, parent, run, more = '') => ({
  pid,
  parent,
  name: 'chrome.exe',
  commandLine: `"C:\\Chrome\\chrome.exe" ${more} --user-data-dir="${laptop.at('runs', run, 'profile')}"`,
})

/** `hold`, once it has the lock. → its process */
async function holding(id) {
  const child = laptop.start('ctl.mjs', ['hold', id])
  await once(child.stdout, 'data')
  return child
}

describe.skipIf(process.platform === 'win32')('undoing a run', () => {
  const lost = () => {
    laptop.windows({ tasks: [{ name: 'websfm-bench-1', state: 'Running' }] })
    laptop.write('state/power.json', { former: QUIET, set: BALANCED })
    laptop.write('runs/1/profile/a', 'x')
  }

  it('gives the scheme back, and does each other step, whatever step fails', async () => {
    lost()
    laptop.windows({ fail: ['Win32_Process'] })
    const { restored, removedTasks, errors } = await laptop.ctl('repair')
    expect(restored).toEqual({ former: QUIET, found: BALANCED, active: QUIET })
    expect(removedTasks).toEqual(['websfm-bench-1'])
    expect(errors.map((e) => e.split(' failed:')[0])).toEqual(['ending the programs', 'closing the browser'])
    expect(scheme()).toBe(QUIET)
    expect(existsSync(laptop.at('runs/1/profile'))).toBe(false)
    // The owner's scheme does not wait for the slow steps.
    expect(laptop.calls()[0]).toContain('powercfg.exe')
    expect(laptop.calls().findIndex((c) => c.includes(QUIET))).toBeLessThan(
      laptop.calls().findIndex((c) => c.includes('ScheduledTask')),
    )
  })

  it('gives what a finished run wrote although its repair fails, and says so', async () => {
    lost()
    laptop.write('runs/1/done.json', { exit: 0 })
    laptop.windows({ fail: ['/setactive'] })
    const answer = await laptop.ctl('cancel', '1')
    expect(answer.done).toEqual({ exit: 0 })
    expect(answer.repair.errors).toEqual([expect.stringMatching(/^restoring the power scheme failed/)])
    expect(laptop.read('state/power.json')).toContain(QUIET) // for the next repair
  })

  it('ends a run whose agent does not answer, the power scheme first', async () => {
    lost()
    laptop.write('runs/1/job.json', { answerSeconds: 1 })
    laptop.write('runs/1/agent.alive', '') // it seems to go on
    const { done, repair } = await laptop.ctl('cancel', '1')
    expect(done).toBeNull()
    expect(repair).toMatchObject({ errors: [], removedTasks: ['websfm-bench-1'], restored: { active: QUIET } })
    expect(laptop.calls().slice(0, 3).join()).toMatch(/^powercfg.exe .*,powercfg.exe \/setactive .*,powercfg.exe /)
    expect(existsSync(laptop.at('runs/1/agent.alive'))).toBe(false)
  })

  it('removes the agents of before, but none that is in use or that a run was made with', async () => {
    for (const name of ['old', 'running', 'waiting']) laptop.write(`agent/${name}/ctl.mjs`, '')
    laptop.write('runs/1/about.json', { agent: 'waiting' })
    laptop.windows({
      processes: [{ pid: 5, parent: 1, name: 'node.exe', commandLine: `node "${laptop.at('agent/running/ctl.mjs')}"` }],
    })
    expect((await laptop.ctl('repair')).errors).toEqual([])
    expect(readdirSync(laptop.at('agent')).sort()).toEqual(['running', 'test', 'waiting'])
  })

  it('ends the root of a browser with its tree, and asks again before it ends more', async () => {
    laptop.windows({
      processes: [
        browser(12, 11, '1', '--type=renderer'),
        browser(11, 1, '1'),
        browser(13, 99, '1', '--type=gpu-process'), // its browser is gone
        browser(20, 1, '../../Users/owner'),
        { ...browser(21, 1, '1'), commandLine: `chrome.exe "${laptop.at('runs', '1', 'profile')}"` },
      ],
    })
    expect((await laptop.ctl('repair')).killed).toBe(2)
    const ended = laptop.calls().filter((c) => c.startsWith('taskkill'))
    expect(ended.map((c) => c.split(' ').at(-1))).toEqual(['11', '13'])
    expect(JSON.parse(laptop.says('processes')).map((p) => p.pid)).toEqual([20, 21])
  })

  it('keeps the temporary files of npm in the bench folder', async () => {
    laptop.write('tree/package-lock.json', '{}')
    expect(await laptop.ctl('install')).toEqual({ installed: true })
    expect(laptop.says('npm-temp')).toBe(`${laptop.at('tmp')} ${laptop.at('tmp')}`)
  })
})

describe.skipIf(process.platform === 'win32')('one run at a time', () => {
  it('refuses a second run and a repair until the first one lets go', async () => {
    const first = await holding('1')
    for (const words of [['hold', '2'], ['repair'], ['repair', '2']])
      expect(await laptop.ctl(...words)).toEqual({ error: expect.stringMatching(/in use by 1/) })
    expect((await laptop.ctl('repair', '1')).errors).toEqual([])
    first.stdin.end()
    await once(first, 'close')
    expect(readdirSync(laptop.at('state'))).toEqual([])
    expect((await laptop.ctl('repair')).errors).toEqual([])
    expect(readdirSync(laptop.at('state'))).toEqual([])
  })

  it('takes over from an owner that has ended or was silent for long, and from no other', async () => {
    const gone = laptop.start('manifest.mjs', [])
    await once(gone, 'close')
    const taken = async (pid, silentMinutes) => {
      laptop.write(LOCK, { id: '1', pid })
      const at = new Date(Date.now() - silentMinutes * 60_000)
      utimesSync(laptop.at(LOCK), at, at)
      return !(await laptop.ctl('repair')).error
    }
    expect(await taken(gone.pid, 0)).toBe(true)
    expect(await taken(process.pid, 10)).toBe(true)
    expect(await taken(process.pid, 0)).toBe(false)
  })

  it('starts no run beside one that goes on, or without the lock', async () => {
    laptop.write('runs/2/job.json', { maxMinutes: 1 })
    expect((await laptop.ctl('start', '2')).error).toMatch(/lock is not held/)
    const second = await holding('2')
    laptop.write('runs/1/agent.alive', '')
    expect((await laptop.ctl('start', '2')).error).toMatch(/a run is going on \(1\)/)
    second.kill()
  })

  it("starts no run while the owner's program has work", async () => {
    laptop.write('runs/2/job.json', { maxMinutes: 1, busyWith: 'ci.exe' })
    const ci = { pid: 5, parent: 1, name: 'ci.exe', commandLine: 'ci.exe' }
    laptop.windows({ processes: [ci, { pid: 6, parent: 5, name: 'build.exe', commandLine: 'build.exe' }] })
    const held = await holding('2')
    expect((await laptop.ctl('start', '2')).error).toMatch(/ci.exe has work/)
    expect(laptop.says('agent-pid')).toBeNull()
    laptop.windows({ processes: [] })
    expect((await laptop.ctl('start', '2')).error).toMatch(/ci.exe does not run/)
    laptop.windows({ processes: [ci] })
    expect((await laptop.ctl('start', '2')).error).toBeUndefined()
    held.kill()
    // At the lowest priority there, and at the normal one on a computer without such a program.
    const priority = () => /-Priority (\d+)/.exec(laptop.calls().findLast((c) => c.includes(' Register-')))[1]
    expect(priority()).toBe('10')
    laptop.write('runs/2/job.json', { maxMinutes: 1 })
    const again = await holding('2')
    rmSync(laptop.at('runs/2/agent.alive'), { force: true })
    await laptop.ctl('start', '2')
    expect(priority()).toBe('4')
    again.kill()
  })
})

describe.skipIf(process.platform === 'win32')('the agent', () => {
  const NEVER = 'setTimeout(() => {}, 60_000)'
  /** One run of agent.mjs with a sampler and a bench of a few lines. → done.json */
  async function agentRun({ sampler = null, bench, trouble = {}, during = async () => {}, busyWith }) {
    laptop.windows({ scheme: QUIET })
    const text =
      "import os, sys, time\nof = lambda name: sys.argv[sys.argv.index(name) + 1]\nopen(of('--out'), 'w').write('{}\\n')\n"
    const untilStopped =
      "while os.path.exists(of('--out')) and not os.path.exists(of('--stop-file')): time.sleep(0.05)\n"
    laptop.write('agent/test/sampler.py', text + (sampler ?? untilStopped))
    laptop.write('tree/scripts/bench/websfm/run-bench.mjs', `console.log('== gpu: nvidia ampere')\n${bench}`)
    laptop.write('runs/1/profile/a', 'x')
    laptop.write('runs/1/heartbeat', '')
    const job = {
      gpu: 'nvidia',
      mode: 'time',
      maxMinutes: 1,
      heartbeatSeconds: 45,
      python: 'python3',
      task: 't',
      busyWith,
    }
    laptop.write('runs/1/job.json', job)
    const env = Object.fromEntries(
      Object.entries(trouble).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
    )
    const agent = laptop.start('agent.mjs', [laptop.at('runs/1/job.json')], env)
    const over = once(agent, 'close')
    await during()
    await over
    // Whatever happened: the owner's scheme is back, and the run says how it ended.
    expect(scheme()).toBe(QUIET)
    expect(laptop.read('state/power.json')).toBeNull()
    expect(existsSync(laptop.at('runs/1/profile'))).toBe(false)
    return JSON.parse(laptop.read('runs/1/done.json'))
  }

  it('ends a run whose sampler ended, and says so', async () => {
    const done = await agentRun({ sampler: 'time.sleep(0.3)\nsys.exit(4)', bench: NEVER })
    expect(done).toMatchObject({ exit: 1, reason: 'the sampler ended before the run (exit 4)' })
  })

  // The sampler says `now` until the test tells it more (the file `owner`), then that.
  const owner = (then) => `import json
def line(programs, age=0): return json.dumps({'t': round(time.time() * 1000) - age, 'ownerPrograms': programs}) + '\\n'
out = open(of('--out'), 'a')
while os.path.exists(of('--out')) and not os.path.exists(of('--stop-file')):
    out.write(line(0) if not os.path.exists(of('--out') + '.owner') else ${then})
    out.flush()
    time.sleep(0.05)
`
  it.each([
    ['gets work', 'line(1)', /^ci.exe has work of the owner's$/],
    ['is not seen any more', "'x' * 70000 + '\\n' + line(0, 20000)", /nothing tells whether ci.exe has work/],
  ])("ends a run when the owner's program %s", async (_, then, reason) => {
    const done = await agentRun({
      sampler: owner(then),
      bench: NEVER,
      busyWith: 'ci.exe',
      during: async () => {
        while (!laptop.read('runs/1/console.log')?.includes('== gpu')) await new Promise((r) => setTimeout(r, 20))
        laptop.write('runs/1/samples.jsonl.owner', '')
      },
    })
    expect(done).toMatchObject({ exit: 1, reason: expect.stringMatching(reason), adapter: { ok: true } })
  })

  it("notes the GPU's target temperature, and the power as the run ends", async () => {
    const done = await agentRun({
      bench: 'setTimeout(() => {}, 1500)',
      during: async () => {
        while (!laptop.read('runs/1/console.log')?.includes('== gpu')) await new Promise((r) => setTimeout(r, 20))
        laptop.windows({ ac: 'Offline', scheme: QUIET })
      },
    })
    expect(done).toMatchObject({
      exit: 0,
      reason: null,
      gpuTargetTempC: 87,
      power: { former: QUIET, set: BALANCED },
      end: { powerScheme: QUIET, acPower: false },
    })
  })

  it.each([
    ['a sign of life', [{ call: 'writeFileSync', file: 'agent.alive', from: 2 }]],
    ['a sign of life moved into place', [{ call: 'renameSync', file: 'agent.alive', from: 2 }]],
    ['a line in the console', [{ call: 'appendFileSync', file: 'console.log', from: 1 }]],
    ['the result moved into place, for a moment', [{ call: 'renameSync', file: 'done.json', from: 1, times: 3 }]],
    ['the result moved into place, for good', [{ call: 'renameSync', file: 'done.json', from: 1 }]],
  ])('goes on when it cannot write %s', async (what, FAKE_FS) => {
    const done = await agentRun({ bench: 'setTimeout(() => {}, 1500)', trouble: { FAKE_FS } })
    expect(done).toMatchObject({ exit: 0, reason: null, restored: { active: QUIET } })
    // Only one that stays in the way is written in place at last.
    expect(laptop.read('runs/1/console.log').includes('not renamed')).toBe(what.endsWith('for good'))
  })

  it('gives the scheme back although the sampler cannot be told to stop', async () => {
    const FAKE_FS = [{ call: 'writeFileSync', file: 'sampler.stop', from: 1 }]
    const done = await agentRun({ bench: '', trouble: { FAKE_FS } })
    expect(done).toMatchObject({ exit: 1, reason: expect.stringMatching(/^stopping the sampler failed/) })
  })

  it.each(['throw', 'reject'])('ends a run in order after an error that no step caught (%s)', async (FAKE_ERROR) => {
    const done = await agentRun({ bench: NEVER, trouble: { FAKE_ERROR } })
    expect(done).toMatchObject({ exit: 1, reason: 'an error in the agent: played', restored: { former: QUIET } })
  })

  it('gives the scheme back before all else, and waits 10 s at most for the mains power', async () => {
    laptop.windows({ hang: ['PowerLineStatus'] })
    const done = await agentRun({ sampler: 'time.sleep(1)\nsys.exit(4)', bench: NEVER })
    expect(done.end).toEqual({ powerScheme: BALANCED, acPower: null })
    const calls = laptop.calls()
    const first = (text) => calls.findIndex((c) => c.includes(text))
    expect(first(QUIET)).toBeGreaterThan(0)
    for (const later of ['taskkill', 'PowerLineStatus', 'Win32_Process'])
      expect(first(later), later).toBeGreaterThan(first(QUIET))
  })
})
