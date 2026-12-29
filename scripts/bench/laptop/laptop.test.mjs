// The parts of a run on the laptop that need no laptop: what is copied, what goes into a
// command line, the power marker, and how the record is read from what a run left.
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import {
  adapterCheck,
  isRunBrowser,
  markerBefore,
  namesBelow,
  parseSchemeGuid,
  parseTargetTemp,
  psQuote,
  restoreAction,
} from './agent/shared.mjs'
import { copyPlan, datasetName, laptopConfig, putBatch, remoteCommand, sftpQuote } from './job.mjs'
import { laptopRecord, runExit, throttledForHeat } from './record.mjs'
import { refuseGpuRun } from './noGpuRuns.mjs'
import { answerOf } from './ssh.mjs'

const BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e'
const QUIET = '64a64f24-65b9-4b56-befd-5ec1eaced9b3'

describe('copy', () => {
  it('sends what differs in size or hash and deletes what is gone here', () => {
    const f = (size, sha256) => ({ size, sha256 })
    const local = { 'same': f(1, 'a'), 'grown': f(2, 'b'), 'changed': f(1, 'c'), 'new/one': f(1, 'd') }
    const remote = { same: f(1, 'a'), grown: f(1, 'b'), changed: f(1, 'x'), old: f(1, 'e') }
    expect(copyPlan(local, remote)).toEqual({ put: ['grown', 'changed', 'new/one'], remove: ['old'] })
    expect(copyPlan(local, local)).toEqual({ put: [], remove: [] })
  })

  it('makes the folders before the files, in the names SFTP takes', () => {
    expect(putBatch('/from', 'C:\\websfm-bench\\data', ['a/b c.jpg'])).toEqual([
      '-mkdir "/C:/websfm-bench"',
      '-mkdir "/C:/websfm-bench/data"',
      '-mkdir "/C:/websfm-bench/data/a"',
      'put "/from/a/b c.jpg" "/C:/websfm-bench/data/a/b c.jpg"',
    ])
    expect(datasetName('/sets/Sand Key/images')).toBe('Sand-Key')
  })
})

describe('quoting', () => {
  it('lets no word through that the shell of the laptop would read', () => {
    expect(remoteCommand(['node', 'C:\\websfm-bench\\agent\\ctl.mjs', 'watch', '2026-1'])).toBe(
      'node C:\\websfm-bench\\agent\\ctl.mjs watch 2026-1',
    )
    for (const word of ['a b', 'a&b', 'a|b', '%TEMP%', '"a"', 'a>b', ''])
      expect(() => remoteCommand(['node', word])).toThrow()
    expect(sftpQuote('a"b\\c')).toBe('"a\\"b\\\\c"')
    expect(() => sftpQuote('a\nrm x')).toThrow()
    expect(psQuote("it's")).toBe("'it''s'")
  })
})

describe.skipIf(process.platform === 'win32')('a computer without GPU runs', () => {
  it('is known by each alias, name and address, without a connection', async () => {
    const dir = tempDir('websfm-ssh-')
    const connected = join(dir, 'connected')
    const config = `Host box
  HostName 127.0.0.1
Host other
  HostName 127.0.0.2
Host *
  ProxyCommand touch ${connected}
`
    writeFileSync(join(dir, 'config'), config)
    const ssh = ['ssh', '-F', join(dir, 'config')]
    const ask = (host, mark = 'me@box') => refuseGpuRun(host, { marked: { [mark]: 'it hangs' }, ssh })
    for (const host of ['box', 'root@box', '127.0.0.1', 'localhost']) {
      await expect(ask(host), host).rejects.toThrow('it hangs')
      await expect(ask('box', host), host).rejects.toThrow('it hangs')
    }
    await expect(ask('other')).resolves.toBeUndefined()
    // Not known is not allowed, on either side.
    await expect(ask('nowhere.invalid')).rejects.toThrow(/cannot tell/)
    await expect(ask('other', 'nowhere.invalid')).rejects.toThrow(/cannot tell/)
    await expect(refuseGpuRun('nowhere.invalid', { marked: {}, ssh })).resolves.toBeUndefined()
    expect(existsSync(connected)).toBe(false)
  })
})

describe('power scheme', () => {
  it('reads the scheme from localized text', () => {
    expect(parseSchemeGuid(`GUID combinazione risparmio energia: ${QUIET.toUpperCase()}  (Silent)`)).toBe(QUIET)
    expect(parseSchemeGuid('Accesso negato.')).toBeNull()
  })

  it('keeps the first former scheme until it is restored', () => {
    const marker = markerBefore(null, QUIET)
    expect(marker).toEqual({ former: QUIET, set: BALANCED })
    // A restore did not happen: the next run sees Balanced and must not take it as the owner's.
    expect(markerBefore(marker, BALANCED)).toBe(marker)
    expect(restoreAction(marker, BALANCED)).toEqual({ setTo: QUIET })
    expect(restoreAction(marker, QUIET)).toEqual({ setTo: QUIET })
    // Another one was chosen since: it stays.
    expect(restoreAction(marker, '00000000-0000-0000-0000-000000000000')).toEqual({ setTo: null })
    expect(restoreAction(null, BALANCED)).toBeNull()
  })
})

describe('the run', () => {
  const cfg = {
    name: 'a',
    images: '/sets/a/images',
    stages: 'detect',
    procTrace: 5,
    chromeArgs: ['--enable-features=Vulkan,Other', '--use-angle=vulkan', '--use-webgpu-power-preference=x', '--x'],
  }
  const where = { images: 'C:\\i', build: 'C:\\b', out: 'C:\\o', profile: 'C:\\p' }

  it('gives the laptop its own paths and the Chrome switch of the asked GPU', () => {
    const made = laptopConfig(cfg, { ...where, gpu: 'nvidia', set: { stages: 'match' } })
    expect(made).toMatchObject({ ...where, stages: 'match', headed: false })
    expect(made.procTrace).toBeUndefined()
    expect(made.chromeArgs).toEqual([
      '--enable-features=Other',
      '--x',
      '--enable-unsafe-webgpu',
      '--ignore-gpu-blocklist',
      '--force_high_performance_gpu',
    ])
    expect(laptopConfig(cfg, { ...where, gpu: 'amd' }).chromeArgs).toContain('--force_low_power_gpu')
    // The only GPU of its computer: there is nothing to switch to.
    expect(laptopConfig(cfg, { ...where, gpu: 'intel' }).chromeArgs).toEqual(made.chromeArgs.slice(0, -1))
    expect(() => laptopConfig(cfg, { ...where, gpu: 'matrox' })).toThrow(/--gpu/)
    expect(() => laptopConfig({ ...cfg, reference: 'r.json' }, { ...where, gpu: 'amd' })).toThrow(/reference/)
  })

  it('takes only the adapter that was asked for', () => {
    expect(adapterCheck('== build: 1\n', 'amd')).toBeNull()
    expect(adapterCheck('x\n== gpu: amd rdna-2\n', 'amd')).toEqual({ text: 'amd rdna-2', ok: true })
    for (const text of ['amd rdna-2', 'none', 'nvidia swiftshader (software)'])
      expect(adapterCheck(`== gpu: ${text}\n`, 'nvidia').ok).toBe(false)
  })

  it("counts only the browsers of the runs' profiles", () => {
    const runs = 'C:\\websfm-bench\\runs'
    expect(isRunBrowser('chrome.exe --user-data-dir="c:/websfm-bench/runs/1/profile"', runs)).toBe(true)
    expect(isRunBrowser('chrome.exe --user-data-dir="C:\\websfm-bench\\runs2\\profile"', runs)).toBe(false)
    expect(isRunBrowser('"C:\\a b\\chrome.exe" "--user-data-dir=C:\\websfm-bench\\runs\\a b\\profile" --x', runs)).toBe(
      true,
    )
    for (const line of [
      'chrome.exe --type=renderer',
      'chrome.exe C:\\websfm-bench\\runs\\1\\profile\\a.html',
      'chrome.exe --user-data-dir=D:\\me --disk-cache-dir=C:\\websfm-bench\\runs\\1\\profile',
      'chrome.exe --user-data-dir=C:\\websfm-bench\\runs\\..\\..\\me',
      'chrome.exe --user-data-dir=D:\\C:\\websfm-bench\\runs\\1',
      'chrome.exe --single-argument --user-data-dir=C:\\websfm-bench\\runs\\1\\profile',
      null,
    ])
      expect(isRunBrowser(line, runs), line).toBe(false)
  })

  it("counts only the programs of the bench's folder", () => {
    const root = 'C:\\websfm-bench'
    expect(namesBelow('node "c:/websfm-bench/agent/agent.mjs" 1', root)).toBe(true)
    expect(namesBelow('node C:\\websfm-bench2\\agent.mjs', root)).toBe(false)
    expect(namesBelow('node C:\\websfm-bench', root)).toBe(false)
  })

  it('reads the answer of a command among what else it printed', () => {
    expect(answerOf('npm warn\r\n@@ {"a":1}\r\n')).toEqual({ a: 1 })
    expect(answerOf('nothing\n')).toBeNull()
  })

  it('records the stages of a run with what Windows gives, and why it ended', () => {
    const sample = (t, v) => ({ t, anonBytes: v, pssBytes: null, workingSetBytes: 2 * v, vramSharedBytes: 3 * v })
    const run = {
      done: { startedAtMs: 0, finishedAtMs: 10_000, exit: 0, signal: null, reason: null, power: null },
      result: {
        stages: { depth: { engineSpans: [{ startEpochMs: 1000, endEpochMs: 2000 }], digest: 'sha256:1' } },
      },
      samples: [sample(500, 9), sample(1500, 5), sample(2500, 8)],
      config: {},
      state: { drivers: [{ name: 'AMD Radeon', driver: '32' }], acPower: true },
      gpu: 'amd',
      logTail: '',
    }
    const record = laptopRecord(run)
    expect(record.stages.depth).toMatchObject({
      digest: 'sha256:1',
      peakAnonBytes: 5,
      peakWorkingSetBytes: 10,
      peakVramSharedBytes: 15,
      peakPssBytes: null,
      peakVramBytes: null,
    })
    expect(record.total).toMatchObject({ peakWorkingSetBytes: 10, peakVramSharedBytes: 15 })
    expect(record.environment.driver).toBe('32')
    expect(record.result.state).toBe('ok')
    const cancelled = laptopRecord({ ...run, done: { ...run.done, exit: 1, reason: 'cancelled' } })
    expect(cancelled.result).toMatchObject({ state: 'crash', reason: 'cancelled' })
    const named = laptopRecord({ ...run, done: { ...run.done, exit: 1, reason: 'no C:\\Users\\Ann B\\x' } })
    expect(named.result.reason).not.toContain('Ann')
    expect(laptopRecord({ ...run, result: null, done: { ...run.done, exit: 3, reason: 'x' } }).result.state).toBe(
      'wrong-backend',
    )
  })
})

describe('the machine of a run', () => {
  const at = (throttle, gpuTempC) => ({ t: 0, throttle, gpuTempC })
  const environment = (samples, done = {}) =>
    laptopRecord({
      done: { startedAtMs: 0, finishedAtMs: 0, exit: 0, ...done },
      result: null,
      samples,
      config: {},
      state: { drivers: [], acPower: true },
      gpu: 'nvidia',
      logTail: '',
    }).environment

  it('takes the thermal reason that comes with the power cap for heat only at the target temperature', () => {
    expect(throttledForHeat([at(1, 47), at(36, 48)], 87)).toBe(false)
    expect(throttledForHeat([at(1, 47), at(36, 87)], 87)).toBe(true)
    expect(throttledForHeat([at(1, 47), at(4, 60)], 87)).toBe(false)
    // Without the power cap, or by the hardware, it is heat at any temperature.
    expect(throttledForHeat([at(0x20, 48)], 87)).toBe(true)
    expect(throttledForHeat([at(0x44, 48)], 87)).toBe(true)
    // Unknown temperatures cannot clear it, and an unread sample leaves the run unknown.
    expect(throttledForHeat([at(36, 48)], null)).toBe(true)
    expect(throttledForHeat([at(36, null)], 87)).toBe(true)
    expect(throttledForHeat([at(null, null), at(1, 47)], 87)).toBeNull()
    expect(throttledForHeat([], 87)).toBeNull()
    expect(parseTargetTemp('  GPU Slowdown Temp : 95 C\r\n  GPU Target Temperature Specification  : 87 C\r\n')).toBe(87)
    expect(parseTargetTemp('  GPU Target Temperature : N/A\n')).toBeNull()
  })

  it("keeps the driver's own words beside the verdict", () => {
    expect(environment([at(36, 48), at(1, 47), at(36, 49)], { gpuTargetTempC: 87 })).toMatchObject({
      gpuThrottled: false,
      gpuTargetTempC: 87,
      gpuClockReasons: [
        { bits: 1, samples: 1, maxTempC: 47 },
        { bits: 36, samples: 2, maxTempC: 49 },
      ],
    })
  })

  it("says when the owner's program had work beside the run", () => {
    const seen = (...counts) => environment(counts.map((ownerPrograms, t) => ({ t, ownerPrograms }))).ownerPrograms
    expect(seen(0, 2, 1, 0)).toEqual({ samples: 2, most: 2, firstAtMs: 1 })
    expect(seen(0, 0)).toEqual({ samples: 0, most: 0, firstAtMs: null })
    expect(seen(undefined)).toBeNull()
  })

  it('says whether the power was another one at the end', () => {
    const changed = (powerScheme, acPower) =>
      environment([], { power: { set: BALANCED, former: QUIET }, end: { powerScheme, acPower } }).powerChanged
    expect(changed(BALANCED, true)).toBe(false)
    expect(changed(QUIET, true)).toBe(true)
    expect(changed(BALANCED, false)).toBe(true)
    expect(changed(BALANCED, null)).toBeNull()
    expect(environment([]).powerChanged).toBeNull()
  })

  it('ends with 0 only for a good run that was cleaned up after', () => {
    const good = { exit: 0, reason: null, adapter: { ok: true } }
    expect(runExit({ done: good, errors: [] })).toBe(0)
    expect(runExit({ done: good, errors: ['restoring the power scheme failed: x'] })).toBe(1)
    expect(runExit({ done: { ...good, reason: 'the sampler ended' }, errors: [] })).toBe(1)
    expect(runExit({ done: { ...good, adapter: null }, errors: [] })).toBe(1)
    expect(runExit({ done: { ...good, exit: 3 }, errors: ['x'] })).toBe(3)
    expect(runExit({ done: good, errors: [], interrupted: 'SIGINT' })).toBe(1)
  })
})

// The sampler's own arithmetic, which needs no Windows.
const SAMPLER_PARTS = `import json, sys
sys.path.insert(0, sys.argv[1])
import sampler as s
engine = lambda pid, eng, value: (f'pid_{pid}_luid_0x0_0xA_phys_0_eng_{eng}_engtype_Compute_0', value)
items = [engine(1, 0, 30), engine(2, 0, 40), engine(1, 1, 50), engine(9, 0, 60)]
memory = [('pid_1_luid_0x0_0xA_phys_0', 5), ('pid_9_luid_0x0_0xA_phys_0', 7), ('_Total', 1)]
totals = s.Totals()
names = {(0, 10): ('nvidia', 'x')}
# nvidia-smi, slow to answer and then gone.
popen = s.subprocess.Popen
s.subprocess.Popen = lambda *a, **k: popen(
    [sys.executable, '-c', "import time; time.sleep(0.3); print('49, 1035, 0x24, 5', flush=True); time.sleep(0.3)"],
    stdout=s.subprocess.PIPE, text=True)
smi = s.NvidiaSmi()
smi.answered.wait(5)
first = smi.values['throttle']
smi.join()
seen = [totals.add({}), totals.add({(1, 0): (1.0, 10), (2, 0): (2.0, 20)}), totals.add({(1, 0): (3.0, 30)})]
print(json.dumps([
    s.engine_use(items, {1, 2})[(0, 10)], s.engine_use(items)[(0, 10)], s.memory_use(memory, {1})[(0, 10)],
    sorted(s.descendants({1: (0, 5), 2: (1, 6), 3: (2, 7), 4: (1, 4), 5: (99, 9)}, [1])), seen,
    s.parse_nvidia('49.34, 1035, 0x0000000000000024, [N/A]'),
    [s.over_adapters(use, known, max) for use, known in
     (({(0, 10): 0}, names), ({}, names), ({(0, 10): 5}, {}), ({(0, 11): 5}, names))],
    [first, smi.values['throttle']],
    s.started_by('ci.exe', {1: (0, 'ci.exe'), 2: (1, 'a.exe'), 3: (2, 'b.exe'), 4: (1, 'c.exe')}),
    [s.profile_of('chrome.exe "--user-data-dir=C:\\\\a b" x'), s.profile_of('chrome.exe C:\\\\a')],
]))
`

describe.skipIf(process.platform !== 'linux')('the Windows sampler', () => {
  it('adds up engines, memory, processes and counters', () => {
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    const args = ['-c', SAMPLER_PARTS, join(import.meta.dirname, 'agent')]
    expect(JSON.parse(execFileSync('python3', args, { encoding: 'utf8', env }))).toEqual([
      70,
      100,
      5,
      // 4 is older than 1, so 1 did not start it; 5 has another parent.
      [1, 2, 3],
      [
        [null, null],
        [3, 30],
        [5, 50],
      ],
      { gpuTempC: 49, gpuMHz: 1035, throttle: 36, gpuBusy: null },
      // A read 0 stays; nothing read, no adapter known, and an unknown adapter's value are no 0.
      [0, null, null, null],
      [36, null],
      2,
      ['C:\\a b', null],
    ])
  })
})
