// The run record: samples attributed to stages by time, how a run ended, and the ratio of a
// campaign from its lines alone.
import { describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendRecord, compare, machineReadings, outcomeOf, readRecords, stagesOf } from './records.mjs'

// A line every 500 ms from t = 1000; the browser appears at 1500 and is gone at 4500.
const line = (t, v) => ({ t, throttle: 0, cpuMHz: 4000, gpuTempC: 40, cpuTempC: 50, ...v })
const browser = (cpuS, pssBytes, gpuUtil, ioWriteBytes) => ({
  cpuS,
  pssBytes,
  anonBytes: pssBytes / 2,
  vramBytes: 7,
  gpuUtil,
  ioWriteBytes,
  profileBytes: pssBytes / 10,
})
const none = { cpuS: null, pssBytes: null, anonBytes: null, vramBytes: null, gpuUtil: null, ioWriteBytes: null }
const samples = [
  line(1000, { ...none, profileBytes: null }),
  line(1500, browser(1, 100, 0, 0)),
  line(2000, browser(2, 300, 50, 1000)),
  line(2500, browser(4, 500, 100, 3000)),
  line(3000, browser(5, 400, 100, 3000)),
  line(3500, browser(5, 900, 0, 9000)),
]

// A stage's timing as the bench writes it, from the spans in which the app worked.
const timing = (...spans) => ({
  startEpochMs: spans[0][0],
  endEpochMs: spans.at(-1)[1],
  engineSeconds: spans.reduce((a, [s, e]) => a + (e - s) / 1000, 0),
  engineSpans: spans.map(([startEpochMs, endEpochMs]) => ({ startEpochMs, endEpochMs })),
})

describe('stages', () => {
  const result = {
    totalSeconds: 2,
    stages: {
      match: { ...timing([1750, 2750]), backend: 'webgpu', fellBack: false },
      late: timing([9000, 9500]),
    },
  }

  it('takes each value from the samples between start and end', () => {
    const { stages, total } = stagesOf(result, samples)
    expect(stages.match).toMatchObject({
      backend: 'webgpu',
      wallSeconds: 1,
      engineSeconds: 1,
      cpuSeconds: 3, // 1.5 at 1750, 4.5 at 2750: between the readings around each
      bytesWritten: 2500,
      peakPssBytes: 500,
      peakAnonBytes: 250,
      peakVramBytes: 7,
      peakDiskBytes: 50,
      fallbacks: false,
      units: null,
      digest: null,
    })
    // 250 ms at 50 %, 500 ms at 100 %, 250 ms at 100 %.
    expect(stages.match.gpuBusySeconds).toBeCloseTo(0.875, 10)
    // The browser closed before the line that follows the stage's end.
    const closed = [...samples.slice(0, 5), line(3500, none)]
    expect(stagesOf({ stages: { last: timing([2000, 3200]) } }, closed).stages.last).toMatchObject({
      gpuBusySeconds: 1,
    })
    expect(total.wallSeconds).toBe(2)
  })

  it('takes the chain from the time the app worked, whatever the bench did between', () => {
    // The bench hashes from 2100 to 2900: the sample at 2500 is the largest until then.
    const stages = { dense: timing([1500, 2100]), dem: timing([2900, 3100]), octree: timing([1900, 2000]) }
    const { total } = stagesOf({ totalSeconds: 9, stages }, samples)
    expect(total.wallSeconds).toBe(9)
    expect(total.engineSeconds).toBeCloseTo(0.8, 10) // the octree ran beside the dense cloud
    expect(total.peakPssBytes).toBe(400)
    expect(total.cpuSeconds).toBeCloseTo(1.4 + 0.2, 10)
    expect(total.bytesWritten).toBeCloseTo(1400 + 1200, 6)
    // The same inside one stage, and nothing for a chain with a stage that does not tell.
    const split = stagesOf({ stages: { ingest: timing([1500, 2100], [2900, 3100]) } }, samples).stages.ingest
    expect(split).toMatchObject({ peakPssBytes: 400, wallSeconds: 1.6 })
    const untold = { startEpochMs: 3200, endEpochMs: 3300, engineSeconds: null, engineSpans: null }
    expect(stagesOf({ stages: { ...stages, untold } }, samples).total).toMatchObject({
      engineSeconds: null,
      peakPssBytes: null,
    })
  })

  it('gives no GPU time when passes went untimed', () => {
    const gpuPasses = { 'match.full': { count: 4, ms: 8 } }
    const gpu = (more) => stagesOf({ stages: { match: { ...timing([1750, 2750]), ...more } } }, []).stages.match
    expect(gpu({ gpuPasses, gpuIdleMs: 3 })).toMatchObject({ gpuPasses, gpuIdleMs: 3, gpuPassesDropped: 0 })
    expect(gpu({ gpuPasses, gpuIdleMs: 3, gpuPassesDropped: 2 })).toMatchObject({
      gpuPasses: { 'match.full': { count: 4, ms: null } },
      gpuIdleMs: null,
      gpuPassesDropped: 2,
    })
    expect(gpu({}).gpuPassesDropped).toBeNull()
  })

  it('gives null, never 0, where no sample can say', () => {
    const { stages } = stagesOf(result, samples)
    expect(stages.late).toMatchObject({ cpuSeconds: null, peakPssBytes: null, gpuBusySeconds: null })
    expect(stagesOf(result, []).stages.match).toMatchObject({ cpuSeconds: null, bytesWritten: null })
  })

  it('says whether the GPU throttled for heat, or that it cannot say', () => {
    expect(machineReadings(samples).gpuThrottled).toBe(false)
    expect(machineReadings([...samples, line(4000, { throttle: 0x40 })]).gpuThrottled).toBe(true)
    expect(machineReadings([...samples, line(4000, { throttle: 0x04 })]).gpuThrottled).toBe(false) // power cap
    expect(machineReadings([...samples, line(4000, { throttle: null })]).gpuThrottled).toBeNull()
    expect(machineReadings([]).gpuThrottled).toBeNull()
  })
})

describe('how a run ended', () => {
  const failed = (error) => ({ stages: { match: { error } } })
  it.each([
    [{ exit: 0, result: { stages: {} } }, 'ok'],
    [{ exit: 0, result: failed('boom') }, 'crash'],
    [{ exit: 1, result: null }, 'crash'],
    [{ exit: 3, result: { error: 'stage match ran on wasm' } }, 'wrong-backend'],
    [{ exit: 1, result: failed('GPU run without the GPU (lost mid-run)') }, 'gpu-lost'],
    [{ exit: 1, result: failed('RangeError: Array buffer allocation failed') }, 'oom'],
  ])('%o is %s', (run, state) => {
    expect(outcomeOf(run).state).toBe(state)
  })
})

describe('comparison', () => {
  const record = (side, pair, wall, more = {}) => ({
    schema: 2,
    campaign: 'c',
    mode: 'time',
    pairs: 2,
    warmup: false,
    block: 0,
    attempt: 1,
    night: '2027-01-01',
    pair,
    side,
    stages: { match: { wallSeconds: wall * 3, engineSeconds: wall } },
    total: { wallSeconds: wall * 4, engineSeconds: wall * 2 },
    result: { state: 'ok', reason: null },
    ...more,
  })
  const block = [record('A', 1, 10), record('B', 1, 11), record('B', 2, 22), record('A', 2, 20)]

  it('reads a cut file and schema 2 lines only, and recomputes the ratio', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rec-'))
    writeFileSync(join(dir, 'records.jsonl'), '{"schema":1,"tool":"websfm"}\n{"schema":2,"cut')
    const warm = record('A', 0, 99, { warmup: true, block: null })
    // A rejected earlier attempt of the block does not count, and is reported.
    const rejected = record('A', 1, 50, { result: { state: 'rejected-noise', reason: 'hot' } })
    for (const r of [warm, rejected, ...block.map((r) => ({ ...r, attempt: 2 }))]) appendRecord(dir, r)
    expect(readRecords(dir)).toHaveLength(6)
    const report = compare(readRecords(dir))
    expect(report).toMatchObject({ campaign: 'c', pairs: 2, failures: [{ state: 'rejected-noise' }] })
    expect(report.rows.map((r) => `${r.stage}.${r.metric}`)).toEqual([
      'match.engineSeconds',
      'match.wallSeconds',
      'total.engineSeconds',
      'total.wallSeconds',
    ])
    expect(report.rows[0].ratio).toBeCloseTo(1.1, 10)
  })

  it('leaves out a block that is incomplete or spans two nights', () => {
    expect(compare(block.slice(0, 3)).pairs).toBe(0)
    expect(compare([...block.slice(0, 3), { ...block[3], night: '2027-01-02' }]).pairs).toBe(0)
  })

  it('does not prove a change with fewer pairs than planned or a wide interval', () => {
    expect(compare(block, { limit: 0.5 }).rows[0].verdict).toBeNull()
    const noisy = [block[0], block[1], record('B', 2, 40), block[3]]
    expect(compare(noisy, { limit: 0.02 }).rows[0].verdict).toBe('not proved')
    const planned = block.map((r) => ({ ...r, pairs: 6 }))
    expect(compare(planned, { limit: 0.5 }).rows[0].verdict).toBe('not proved')
    // The wall time is information: it proves nothing, and refutes nothing.
    expect(compare(planned, { limit: 0.5 }).rows[1]).toMatchObject({ information: true, verdict: null })
  })

  it('reports no time from a memory run', () => {
    const memory = block.map((r) => ({ ...r, mode: 'memory' }))
    expect(compare(memory).rows).toEqual([])
  })
})
