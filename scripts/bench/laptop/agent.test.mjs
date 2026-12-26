// The laptop's side of a run, its own code with a Windows played from files (fakeWindows.mjs):
// what a run that failed leaves behind, whose laptop it is, and what the agent says of a run.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { once } from 'node:events'
import { existsSync, readdirSync, utimesSync } from 'node:fs'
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

const scheme = () => laptop.read('fake/state/scheme')
const browser = (pid, parent, run, more = '') => ({
  pid,
  parent,
  name: 'chrome.exe',
  commandLine: `"C:\\Chrome\\chrome.exe" ${more} --user-data-dir="${laptop.at('runs', run, 'profile')}"`,
})

/** `hold`, once it has the lock. → its process */
async function holding(id) {
  const child = laptop.start('ctl.mjs', 'hold', id)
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
    expect(restored).toEqual({ former: QUIET, active: QUIET })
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
    expect(JSON.parse(laptop.read('fake/state/processes')).map((p) => p.pid)).toEqual([20, 21])
  })

  it('keeps the temporary files of npm in the bench folder', async () => {
    laptop.write('tree/package-lock.json', '{}')
    expect(await laptop.ctl('install')).toEqual({ installed: true })
    expect(laptop.read('fake/state/npm-temp')).toBe(`${laptop.at('tmp')} ${laptop.at('tmp')}`)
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
    const gone = laptop.start('manifest.mjs')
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
})

describe.skipIf(process.platform === 'win32')('the agent', () => {
  /** One run of agent.mjs with a sampler and a bench of a few lines. → done.json */
  async function agentRun(sampler, bench, during = async () => {}) {
    laptop.write(
      'agent/sampler.py',
      `import sys, time\nopen(sys.argv[sys.argv.index('--out') + 1], 'w').write('{}\\n')\n${sampler}`,
    )
    laptop.write('tree/scripts/bench/websfm/run-bench.mjs', `console.log('== gpu: nvidia ampere')\n${bench}`)
    laptop.write('runs/1/profile/a', 'x')
    laptop.write('runs/1/heartbeat', '')
    const python = 'python3'
    laptop.write('runs/1/job.json', {
      gpu: 'nvidia',
      mode: 'time',
      maxMinutes: 1,
      heartbeatSeconds: 45,
      python,
      task: 't',
    })
    const agent = laptop.start('agent.mjs', laptop.at('runs/1/job.json'))
    const over = once(agent, 'close')
    await during()
    await over
    return JSON.parse(laptop.read('runs/1/done.json'))
  }
  const UNTIL_STOPPED = `import os\nstop = sys.argv[sys.argv.index('--stop-file') + 1]\nwhile not os.path.exists(stop): time.sleep(0.05)\n`

  it('ends a run whose sampler ended, and says so', async () => {
    laptop.windows({ scheme: QUIET })
    const done = await agentRun('time.sleep(0.3)\nsys.exit(4)', 'setTimeout(() => {}, 60_000)')
    expect(done).toMatchObject({ exit: 1, reason: 'the sampler ended before the run (exit 4)' })
    expect(scheme()).toBe(QUIET)
    expect(existsSync(laptop.at('runs/1/profile'))).toBe(false)
  })

  it("notes the GPU's target temperature, and the power as the run ends", async () => {
    laptop.windows({ scheme: QUIET })
    const done = await agentRun(UNTIL_STOPPED, 'setTimeout(() => {}, 1500)', async () => {
      while (!laptop.read('runs/1/console.log')?.includes('== gpu')) await new Promise((r) => setTimeout(r, 20))
      laptop.windows({ ac: 'Offline', scheme: '00000000-0000-0000-0000-000000000000' })
    })
    expect(done).toMatchObject({
      exit: 0,
      reason: null,
      gpuTargetTempC: 87,
      power: { former: QUIET, set: BALANCED },
      end: { powerScheme: '00000000-0000-0000-0000-000000000000', acPower: false },
    })
  })
})
