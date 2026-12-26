// The regression gate's verdict (gate-verdict.mjs) on made-up runs, and its sets' roots.
import { describe, expect, it } from 'vitest'
import { createHeightContent, createOrthoContent } from '../../../tests/bench/content.js'
import { RULES, STAGES, baselineOf, environmentKey, judge, ledgerLine, report, runOf } from './gate-verdict.mjs'
import { loadSets, withRoots } from './gate-sets.mjs'

const BACKEND = { match: 'webgpu', depth: 'webgpu', texture: 'webgpu' }
const at = (stage) => STAGES.indexOf(stage)

// What the products of a made-up block show: 64 m of ground in cells of 0.1 m, a DEM that rises
// to the east and an orthophoto (the texture too) of a pattern.
const SIZE = 640
const FRAME = { width: SIZE, height: SIZE, gsd: 0.1, originX: 0, originY: 64 }
function dem({ rise = 0 } = {}) {
  const dem = createHeightContent(FRAME)
  dem.addRows(
    0,
    Float32Array.from({ length: SIZE * SIZE }, (_, i) => 100 + rise + (i % SIZE) / 100),
  )
  const { heights, heightMean, heightMad } = dem.finish()
  return { content: { heights }, metrics: { heightMean, heightMad } }
}
function colours({ shift = 0, black = false } = {}) {
  const ortho = createOrthoContent({ ...FRAME, samples: 3 })
  const bytes = new Uint8Array(SIZE * SIZE * 3)
  for (let i = 0; i < SIZE * SIZE; i++) {
    const c = (i % SIZE) - shift,
      r = Math.floor(i / SIZE)
    const v = black ? 0 : 110 + 50 * Math.sin(c / 4 + Math.sin(r / 9)) * Math.cos(r / 5 + Math.sin(c / 11))
    bytes.fill(v, 3 * i, 3 * i + 3)
  }
  ortho.addRows(0, bytes)
  return ortho.finish()
}
const SHOWN = colours()
const PRODUCTS = {
  dem: dem(),
  ortho: { content: SHOWN },
  texture: { content: { colours: SHOWN.colours } },
}

/** A run-bench result: every other number at 1000, each stage's digest its own name. */
function result({ driver = '1.2', chrome = '150.0.1', stages = {}, error, loggedErrors } = {}) {
  const metrics = (stage) =>
    Object.fromEntries(
      Object.entries(RULES[stage])
        .filter(([, rule]) => !rule.optional && !rule.grid && !rule.patches)
        .map(([name]) => [name, PRODUCTS[stage]?.metrics?.[name] ?? 1000])
        .concat(stage === 'dem' ? [['gsd', 0.1]] : []),
    )
  const made = Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      {
        digest: `sha256:${stage}`,
        backend: BACKEND[stage] ?? null,
        content: PRODUCTS[stage]?.content,
        metrics: metrics(stage),
        ...stages[stage],
      },
    ]),
  )
  for (const [stage, s] of Object.entries(stages)) {
    if (s === null) delete made[stage]
    else if (!STAGES.includes(stage)) made[stage] = s
    else if (s.metrics) made[stage].metrics = { ...metrics(stage), ...s.metrics }
  }
  return {
    driver,
    result: {
      adapter: { vendor: 'nvidia', architecture: 'blackwell' },
      browserVersion: chrome,
      config: {},
      stages: made,
      error,
      loggedErrors,
    },
  }
}
const runFrom = ({ result: r, driver }, photos = { count: 77, sha256: 'aaaa' }) => runOf(r, { driver, photos })
const baseline = baselineOf(null, runFrom(result()), { commit: 'c1', date: '2027-01-02' })
const verdict = (run, o) => judge(run, baseline, o)
const failed = (v) => v.lines.filter((l) => !l.pass).map((l) => l.stage)

describe('environment', () => {
  it('is the GPU, its driver and the major version of Chrome, or unknown', () => {
    const adapter = { vendor: 'nvidia', architecture: 'blackwell' }
    expect(environmentKey({ adapter, driver: '1.2', browserVersion: '150.0.8.1' })).toBe(
      'nvidia blackwell | driver 1.2 | Chrome 150',
    )
    expect(environmentKey({ adapter, driver: null, browserVersion: '150.0' })).toBeNull()
    expect(environmentKey({ adapter: null, driver: '1.2', browserVersion: '150.0' })).toBeNull()
  })
})

describe('judge', () => {
  it('passes the same output, a line per stage', () => {
    const v = verdict(runFrom(result()))
    expect(v).toMatchObject({ pass: true, first: null })
    expect(v.lines.map((l) => l.stage)).toEqual(STAGES)
    expect(report([{ id: 'set', ...v }])).toContain('Gate PASSED')
  })

  it.each([
    // [what, the run, --changed, the stages that fail]
    ['a digest that differs, numbers equal', { stages: { depth: { digest: 'sha256:x' } } }, null, ['depth']],
    [
      'the same, the stage named as changed',
      { stages: { depth: { digest: 'sha256:x' }, mesh: { digest: 'sha256:y' } } },
      'depth',
      [],
    ],
    [
      'a digest that differs before the changed stage',
      { stages: { match: { digest: 'sha256:x' }, mesh: { digest: 'sha256:y' } } },
      'depth',
      ['match'],
    ],
    ['other digests in another environment', { driver: '9.9', stages: { dem: { digest: 'sha256:x' } } }, null, []],
    ['another Chrome major', { chrome: '151.0', stages: { detect: { digest: 'sha256:x' } } }, null, []],
    [
      'a number outside its tolerance in a changed stage',
      { stages: { depth: { digest: 'sha256:x', metrics: { depthCoverage: 990 } } } },
      'depth',
      ['depth'],
    ],
    [
      'a number inside its tolerance, another environment',
      { driver: '9.9', stages: { depth: { metrics: { depthCoverage: 999 } } } },
      null,
      [],
    ],
    [
      'a number that rose too far',
      { driver: '9.9', stages: { dense: { metrics: { points: 1100 } } } },
      null,
      ['dense'],
    ],
    ['a camera lost', { driver: '9.9', stages: { recon: { metrics: { cameras: 999 } } } }, null, ['recon']],
    ['a number not reported', { stages: { ortho: { metrics: { sharpness: null } } } }, null, ['ortho']],
    ['no digest', { stages: { mesh: { digest: null } } }, null, ['mesh']],
    ['a background build that failed', { stages: { octree: { ok: false } } }, null, ['octree']],
    ['a second one', { stages: { 'octree[2]': { ok: false, error: 'full' } } }, null, ['run']],
    ['an error only logged', { loggedErrors: [{ stage: 'dem', message: 'not saved' }] }, null, ['dem']],
    ['one between two stages', { loggedErrors: [{ stage: null, message: 'not saved' }] }, null, ['run']],
    ['heights 1 m too high', { stages: { dem: dem({ rise: 1 }) } }, 'dem', ['dem']],
    ['heights a fifth of a cell too high', { stages: { dem: dem({ rise: 0.02 }) } }, 'dem', []],
    ['an orthophoto shifted by a cell', { stages: { ortho: { content: colours({ shift: 1 }) } } }, 'ortho', ['ortho']],
    ['a black orthophoto', { stages: { ortho: { content: colours({ black: true }) } } }, 'ortho', ['ortho']],
    ['black texture pages', { stages: { texture: { content: colours({ black: true }) } } }, 'texture', ['texture']],
    ['no colours', { stages: { texture: { content: {} } } }, 'texture', ['texture']],
    ['a stage on the wrong backend', { driver: '9.9', stages: { texture: { backend: 'wasm' } } }, null, ['texture']],
  ])('%s', (_, run, changed, stages) => {
    const v = verdict(runFrom(result(run)), { changed })
    expect(failed(v)).toEqual(stages)
    expect(v.first).toBe(stages[0] ?? null)
  })

  it('says in the closing line when no digest was compared', () => {
    const closing = (v, o) =>
      report([{ id: 'set', ...v }], o)
        .split('\n')
        .at(-1)
    expect(closing(verdict(runFrom(result())))).toBe('Gate PASSED')
    const elsewhere = verdict(runFrom(result({ driver: '9.9' })))
    expect(closing(elsewhere)).toMatch(/^Gate PASSED\. ANOTHER ENVIRONMENT \(.*driver 9\.9.*no digest was compared/)
    const changed = verdict(runFrom(result()), { changed: 'depth' })
    expect(closing(changed, { changed: 'depth' })).toMatch(/^Gate PASSED\. From depth on only the numbers/)
  })

  it('names the first stage that differs', () => {
    const v = verdict(runFrom(result({ stages: { dem: { digest: 'sha256:x' }, dense: { digest: 'sha256:y' } } })))
    expect(v.first).toBe('dense')
    expect(report([{ id: 'set', ...v }])).toContain('Gate FAILED: set fails first at dense')
  })

  it('says why a run that stopped fails', () => {
    const stopped = result({ error: { code: 3, stage: 'depth', message: 'left the GPU' } })
    for (const stage of STAGES.slice(at('depth'))) delete stopped.result.stages[stage]
    const v = verdict(runFrom(stopped))
    expect(v.first).toBe('depth')
    expect(v.lines[at('depth')].text).toContain('left the GPU')
    expect(failed(v)).toEqual(STAGES.slice(at('depth')))
  })

  it('fails on an error after the last stage, other photos, or no baseline', () => {
    expect(verdict(runFrom(result({ error: { message: 'time accounting' } }))).first).toBe('run')
    expect(verdict(runFrom(result(), { count: 76, sha256: 'bbbb' })).first).toBe('photos')
    expect(judge(runFrom(result()), undefined).first).toBe('baseline')
    expect(() => verdict(runFrom(result()), { changed: 'lod' })).toThrow(/not a stage/)
  })

  it('judges only the stages the set runs, and reference cameras where the baseline has them', () => {
    const stages = ['detect', 'match', 'recon']
    const seen = (metrics) => runFrom(result({ stages: { recon: { metrics: { positionRms3d: 0.5, ...metrics } } } }))
    const run = seen({ off: 0, medianError: 0.01 })
    const own = baselineOf(null, run, { commit: 'c1', date: '2027-01-02', stages })
    expect(judge(run, own, { stages })).toMatchObject({ pass: true })
    const worse = seen({ off: 1, medianError: 0.02, positionRms3d: 0.52 })
    expect(judge(worse, own, { stages }).lines[2].text).toMatch(/positionRms3d 0.52.*; off 1, .*medianError 0.02/)
    const better = seen({ off: 0, medianError: 0.005, positionRms3d: 0.51 })
    expect(judge(better, own, { stages })).toMatchObject({ pass: true })
  })
})

describe('baseline', () => {
  it('drops other environments with new numbers, and keeps them when one is added', () => {
    const other = runFrom(result({ driver: '9.9' }))
    const o = { commit: 'c2', date: '2027-01-03' }
    const added = baselineOf(baseline, other, { ...o, environmentOnly: true })
    expect(Object.keys(added.digests)).toHaveLength(2)
    expect(added.metrics).toBe(baseline.metrics)
    expect(Object.keys(baselineOf(added, other, o).digests)).toEqual([other.env])
  })

  it('refuses a run with a stage, a digest or a number missing', () => {
    const o = { commit: 'c2', date: '2027-01-03' }
    const without = (run) => () => baselineOf(null, runFrom(result(run)), o)
    expect(without({ stages: { mesh: null } })).toThrow(/mesh/)
    expect(without({ stages: { dem: { digest: null } } })).toThrow(/dem/)
    expect(without({ stages: { dense: { metrics: { points: null } } } })).toThrow(/points/)
    expect(without({ stages: { ortho: { content: {} } } })).toThrow(/colours/)
    expect(without({ error: { message: 'stalled' } })).toThrow(/stalled/)
    expect(without({ loggedErrors: [{ stage: 'dem', message: 'not saved' }] })).toThrow(/not saved/)
    expect(without({ chrome: undefined, driver: null })).toThrow(/not known/)
  })
})

describe('the log the pre-push hook reads', () => {
  const run = { sha: 'abc', dirty: false, pass: true, at: 'now', out: '/o' }
  // The hook takes `clean` and `pass` in the second and third field.
  it.each([
    [{}, 'abc clean pass now /o full'],
    [{ unknown: true }, 'abc clean pass now /o other-environment'],
    [{ changed: 'depth' }, 'abc clean pass-in-part now /o changed=depth'],
    [{ baseline: 'my sets.json' }, 'abc clean pass-in-part now /o baseline=my_sets.json'],
    [{ changed: 'depth', pass: false, dirty: true }, 'abc dirty FAIL now /o changed=depth'],
  ])('%o', (more, line) => {
    expect(ledgerLine({ ...run, ...more })).toBe(line)
  })
})

describe('sets', () => {
  it('takes its folders from the roots, and says how to set a missing one', () => {
    const roots = { data: '/d', eval: '/e' }
    expect(withRoots({ a: '{data}/x', b: ['{eval}/y', 2] }, roots)).toEqual({ a: '/d/x', b: ['/e/y', 2] })
    expect(() => withRoots('{data}/x', { data: null, eval: '/e' })).toThrow(/paths.local.json/)
  })

  it('runs the default set through every stage, and takes more sets on request', () => {
    const roots = { data: '/d', eval: '/e' }
    const usual = loadSets({ roots })
    expect(usual.map((s) => s.stages)).toEqual([STAGES])
    const extra = 'scripts/bench/suites/gate-extra-sets.json'
    expect(loadSets({ roots, extra }).length).toBeGreaterThan(usual.length)
    expect(loadSets({ roots, extra, only: 'eth3d-office' }).map((s) => s.id)).toEqual(['eth3d-office'])
    expect(() => loadSets({ roots, only: 'nope' })).toThrow(/no set/)
  })
})
