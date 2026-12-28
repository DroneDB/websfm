// What a campaign shows, from made-up records.
import { describe, expect, it } from 'vitest'
import { tempDir } from './tempDir.testutil.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compare, digestsOf, judgeChange, metricVerdict } from './compare.mjs'
import { appendRecord, readRecords } from './records.mjs'

const NOISE = [0.004, -0.003, 0.002, -0.004, 0.003, -0.002] // of ln(B/A), a pair each

/**
 * The records of a campaign of six pairs. `b`: B's values as a share of A's, for the chain
 * and the depth stage; `edit(record)` may change one.
 */
function campaign({ mode = 'memory', b = {}, stage = b, digest = () => 'd', edit = () => {}, noise = NOISE } = {}) {
  const A = {
    ...{ engineSeconds: 100, wallSeconds: 110 },
    ...{ peakPssBytes: 8e9, peakAnonBytes: 6e9, peakVramBytes: 4e9, peakDiskBytes: 2e9 },
    ...{ bytesWritten: 3e9, cpuSeconds: 900, gpuBusySeconds: 50 },
  }
  const mine = mode === 'time' ? ['engineSeconds', 'wallSeconds'] : Object.keys(A).filter((k) => !/engine|wall/.test(k))
  const values = (side, share, pair) =>
    Object.fromEntries(
      mine.map((k) => [k, side === 'A' ? A[k] : A[k] * (share[k] ?? 1) * Math.exp(pair ? noise[pair - 1] : 0)]),
    )
  const records = []
  const add = (side, pair, block) => {
    const r = {
      ...{ schema: 2, campaign: 'c', mode, proof: 'card', pairs: 6, attempt: 1, night: null },
      ...{ side, pair, block, warmup: !pair, seq: records.length },
      build: { contentSha256: side },
      dataset: { name: 'aukerman', sha256: '0123456789' },
      stages: { ingest: {}, depth: { ...values(side, stage, pair), digest: digest(side) } },
      total: values(side, b, pair),
      result: { state: 'ok', reason: null },
    }
    edit(r)
    records.push(r)
  }
  add('A', 0, null)
  add('B', 0, null)
  for (let block = 0; block < 3; block++)
    for (const [i, side] of [...(block % 2 ? 'BAAB' : 'ABBA')].entries()) add(side, 2 * block + 1 + (i >> 1), block)
  return records
}
const rowOf = (report, stage, metric) => report.rows.find((r) => r.stage === stage && r.metric === metric)
const crash = (side, seq) => (r) => {
  if (r.side === side && r.seq === seq) r.result = { state: 'oom', reason: 'allocation failed' }
}

describe('a metric', () => {
  it.each([
    // [low, ratio, high] at a limit of 2 %
    [0.95, 0.96, 0.98, 'better'],
    [0.9, 0.96, 1.001, 'no loss'], // the interval holds 1
    [0.975, 0.98, 0.985, 'no loss'], // a gain, but less than 3 %
    [0.99, 1.005, 1.02, 'no loss'],
    [1.005, 1.01, 1.018, 'no loss'], // proved, and inside the limit
    [0.98, 1.01, 1.04, 'not proved'],
    [0.9, 0.96, 1.03, 'not proved'],
    [1.001, 1.02, 1.04, 'worse'],
    [null, 0.5, null, 'not proved'],
  ])('%s < %s < %s is %s', (low, ratio, high, verdict) => {
    expect(metricVerdict({ low, ratio, high }, 0.02)).toBe(verdict)
  })
})

describe('compare', () => {
  it('reads a cut file and schema 2 lines only, and recomputes the ratio', () => {
    const dir = tempDir('rec-')
    writeFileSync(join(dir, 'records.jsonl'), '{"schema":1,"tool":"websfm"}\n{"schema":2,"cut')
    const records = campaign({ mode: 'time', b: { engineSeconds: 1.1 } })
    // A rejected earlier attempt of a block does not count, and is reported.
    const rejected = { ...records[2], attempt: 0, result: { state: 'rejected-noise', reason: 'hot' } }
    for (const r of [rejected, ...records]) appendRecord(dir, r)
    const report = compare(readRecords(dir))
    expect(report).toMatchObject({ campaign: 'c', pairs: 6, failures: [{ state: 'rejected-noise', reason: 'hot' }] })
    expect(rowOf(report, 'total', 'engineSeconds').ratio).toBeCloseTo(1.1, 10)
    expect(rowOf(report, 'total', 'engineSeconds').verdict).toBe('worse')
    expect(rowOf(report, 'depth', 'wallSeconds')).toMatchObject({ information: true, verdict: null })
    // No memory figure from a time run.
    expect(report.rows.some((r) => /Bytes/.test(r.metric))).toBe(false)
  })

  it('says beside a time that B made fewer points or triangles', () => {
    const made = (b) =>
      campaign({
        mode: 'time',
        edit: (r) => (r.stages.depth.metrics = r.side === 'A' ? { points: 1000, triangles: 500 } : b),
      })
    const fewer = made({ points: 900, triangles: 500 })
    const report = compare(fewer)
    for (const stage of ['depth', 'total'])
      expect(rowOf(report, stage, 'engineSeconds').fewer).toEqual([
        { stage: 'depth', count: 'points', a: 1000, b: 900 },
      ])
    expect(judgeChange([fewer], { kind: 'defect' }).notes.join()).toContain('fewer depth points: 900 for 1,000')
    const more = compare(made({ points: 1100, triangles: 500 }))
    expect(more.rows.some((r) => r.fewer)).toBe(false)
  })

  it('leaves out a block that is incomplete or spans two nights', () => {
    const records = campaign()
    expect(compare(records.slice(0, -1)).pairs).toBe(4)
    expect(compare([...records.slice(0, -1), { ...records.at(-1), night: '2027-01-02' }]).pairs).toBe(4)
  })

  it('proves nothing with fewer pairs than planned, or without a pair of values', () => {
    expect(rowOf(compare(campaign().slice(0, -1)), 'total', 'peakPssBytes').verdict).toBe('not proved')
    const unread = compare(campaign({ edit: (r) => (r.stages.depth.peakVramBytes = null) }))
    expect(rowOf(unread, 'depth', 'peakVramBytes')).toMatchObject({ pairs: 0, ratio: null, verdict: 'not proved' })
    expect(rowOf(unread, 'ingest', 'peakPssBytes').verdict).toBe('not proved')
    // A resource nobody uses (the video memory of a run on the processor) is as before.
    const none = compare(campaign({ edit: (r) => (r.total.peakVramBytes = 0) }))
    expect(rowOf(none, 'total', 'peakVramBytes')).toMatchObject({ ratio: 1, verdict: 'no loss' })
  })

  it('gives the GPU use, the CPU time and the bytes written as information', () => {
    const report = compare(campaign({ b: { gpuBusySeconds: 2, cpuSeconds: 2, bytesWritten: 2 } }))
    for (const metric of ['gpuBusySeconds', 'cpuSeconds', 'bytesWritten'])
      expect(rowOf(report, 'total', metric)).toMatchObject({ information: true, verdict: null })
  })

  it('compares the digests over all runs', () => {
    const of = (o) => digestsOf(campaign(o))
    expect(of()).toEqual({ depth: 'equal' })
    expect(of({ digest: (side) => side })).toEqual({ depth: 'differs' })
    let n = 0
    expect(of({ digest: () => String(n++) })).toEqual({ depth: 'A differs from itself' })
    expect(of({ digest: (side) => (side === 'A' ? 'd' : null) })).toEqual({ depth: 'missing' })
    // Variants differ from each other; the builds are held to each other within each.
    const varied = (digest) => of({ edit: (r) => Object.assign(r, { variant: `v${r.pair}` }, digest(r)) })
    const own = (r) => ({ stages: { depth: { digest: `d${r.pair}` } } })
    expect(varied(own)).toEqual({ depth: 'equal' })
    expect(varied((r) => ({ stages: { depth: { digest: r.pair === 3 ? r.side : 'd' } } }))).toEqual({
      depth: 'differs',
    })
  })
})

describe('a change', () => {
  const both = (time, memory = {}) => [campaign({ mode: 'time', ...time }), campaign(memory)]
  const faster = { b: { engineSeconds: 0.9 } }
  const sided = { digest: (side) => side }
  const judge = (campaigns, kind = 'exact', stage) => judgeChange(campaigns, { kind, stage })

  it.each([
    ['a gain and no loss', both(faster), 'exact', 'accept'],
    ['no gain', both({}), 'exact', 'not proved', /no gain/],
    ['no gain, needed by other work', both({}), 'necessary', 'accept'],
    ['a gain of memory', both({}, { b: { peakVramBytes: 0.9 } }), 'method', 'accept'],
    ['faster with more memory', both(faster, { b: { peakPssBytes: 1.1 } }), 'exact', 'reject', /peakPssBytes/],
    ['slower', both({ b: { engineSeconds: 1.04 } }, { b: { peakPssBytes: 0.9 } }), 'exact', 'reject', /engineSeconds/],
    ['a slower correction', both({ b: { engineSeconds: 1.3 } }), 'defect', 'accept'],
    ['a correction with more memory', both({}, { b: { peakVramBytes: 1.1 } }), 'defect', 'reject', /peakVram/],
    ['other digests', both({ ...faster, ...sided }, sided), 'exact', 'reject', /digest of depth differs/],
    ['other digests, not exact', both({ ...faster, ...sided }, sided), 'equivalent', 'accept'],
    ['no digests', both({ ...faster, digest: () => null }), 'exact', 'not proved', /digest of depth: missing/],
    ['no memory campaign', [campaign({ mode: 'time', ...faster })], 'exact', 'not proved', /no memory campaign/],
    ['a crash of B', both({ ...faster, edit: crash('B', 1) }), 'exact', 'reject', /ended with oom.*A completes/],
    ['a crash of A', both({ ...faster, edit: crash('A', 0) }), 'exact', 'accept'],
    [
      'a self-test',
      both({ ...faster, edit: (r) => (r.proof = 'self-test') }),
      'exact',
      'not proved',
      /a self-test proves nothing/,
    ],
  ])('%s: class %4$s', (_, campaigns, kind, verdict, reason) => {
    const result = judge(campaigns, kind)
    expect(result.verdict).toBe(verdict)
    if (reason) expect(result.reasons.join('\n')).toMatch(reason)
    else expect(result.reasons).toEqual([])
  })

  it('takes a gain of 10 % of the stage an exact change is about', () => {
    const stage = both({ stage: { engineSeconds: 0.85 } })
    expect(judge(stage, 'exact', 'depth').verdict).toBe('accept')
    expect(judge(stage, 'exact').verdict).toBe('not proved')
    expect(judge(stage, 'method', 'depth').verdict).toBe('not proved')
    expect(judge(both({ stage: { engineSeconds: 0.93 } }), 'exact', 'depth').verdict).toBe('not proved')
  })

  it('puts memory first: a fifth less buys up to 5 % of time', () => {
    const trade = (engineSeconds, peak, more = {}) => judge(both({ b: { engineSeconds } }, { b: { ...peak, ...more } }))
    const first = trade(1.04, { peakPssBytes: 0.75, peakAnonBytes: 0.75 })
    expect(first.verdict).toBe('accept')
    expect(first.notes.join('\n')).toMatch(/memory first/)
    expect(trade(1.04, { peakVramBytes: 0.75 }).verdict).toBe('accept')
    expect(trade(1.04, { peakPssBytes: 0.85 }).verdict).toBe('reject')
    expect(trade(1.049, { peakPssBytes: 0.75 }).verdict).toBe('reject') // the interval passes 5 %
    expect(trade(1.04, { peakPssBytes: 0.75 }, { peakDiskBytes: 1.1 }).verdict).toBe('reject')
  })

  it('counts a loss on every dataset and a gain on any, of the same two builds', () => {
    const other = (records, name) => records.map((r) => ({ ...r, dataset: { name, sha256: name } }))
    const second = both({}).map((c) => other(c, 'waterbury'))
    expect(judge([...both(faster), ...second]).verdict).toBe('accept')
    const slower = both({ b: { engineSeconds: 1.1 } }).map((c) => other(c, 'waterbury'))
    expect(judge([...both(faster), ...slower]).reasons.join()).toMatch(/waterbury.*worse/)
    const build = both(faster)[0].map((r) => ({ ...r, build: { contentSha256: `${r.side}2` } }))
    expect(() => judge([both({})[1], build])).toThrow(/same two builds/)
  })

  it('refuses runs that got their photos in different ways', () => {
    const given = (photoSource, records) => records.map((r) => ({ ...r, environment: { photoSource } }))
    const [time, memory] = both(faster)
    // Records that name no way are of runs that downloaded them.
    expect(() => judge([given('disk', time), memory])).toThrow(/different ways/)
    expect(() => compare([...given('disk', memory.slice(0, 2)), ...given('download', memory.slice(2))])).toThrow(
      /different ways/,
    )
    expect(judge([given('disk', time), given('disk', memory)]).verdict).toBe('accept')
  })
})
