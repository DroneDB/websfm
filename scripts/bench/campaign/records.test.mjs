// The run record: samples attributed to stages by time, and how a run ended.
import { describe, expect, it } from 'vitest'
import { machineReadings, outcomeOf, stagesOf } from './records.mjs'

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
      ok: true,
      error: null,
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

  it('counts, from a frozen input, the stages that run from it and none of the opening', () => {
    const stages = {
      ingest: timing([1000, 1100]),
      openproject: timing([1100, 1900]),
      dense: timing([2000, 2600]),
      octree: { ...timing([2500, 3000]), overlapSeconds: 0.1 },
    }
    const from = stagesOf({ totalSeconds: 9, config: { input: {} }, stages }, samples)
    expect(Object.keys(from.stages)).toEqual(['dense', 'octree'])
    expect(from.total.wallSeconds).toBe(1) // the two overlap
    expect(from.stages).toMatchObject({ dense: { overlapSeconds: null }, octree: { overlapSeconds: 0.1 } })
    expect(from.total.engineSeconds).toBeCloseTo(1, 10)
    // A project opened by a run of its own is a stage of it like any other.
    expect(Object.keys(stagesOf({ totalSeconds: 9, config: {}, stages }, samples).stages)).toHaveLength(4)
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

  it('keeps that a stage failed', () => {
    const stages = { octree: { ...timing([1750, 2750]), ok: false, error: 'full' } }
    expect(stagesOf({ stages }, []).stages.octree).toMatchObject({ ok: false, error: 'full' })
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

  it('says whether the GPU held the locked clock while it worked', () => {
    const held = (...pairs) =>
      machineReadings(
        pairs.map(([gpuBusy, gpuMHz], t) => line(t, { gpuBusy, gpuMHz })),
        2000,
      ).gpuClockHeld
    expect(held([95, 1995], [0, 300], [99, 2090])).toBe(true) // an idle GPU may go slower
    expect(held([95, 1995], [99, 1890])).toBe(false)
    expect(held([95, 1995], [99, 2110])).toBe(false)
    // The use is of the time before: a single sample at the edge of the work is none.
    expect(held([80, 300], ...Array(30).fill([99, 2000]))).toBe(true)
    expect(held([null, 2000], [99, null])).toBeNull()
  })
})

describe('how a run ended', () => {
  const failed = (error) => ({ stages: { match: { error } } })
  it.each([
    [{ exit: 0, result: { stages: {} } }, 'ok'],
    [{ exit: 0, result: failed('boom') }, 'crash'],
    // What a run that ends by itself only reports.
    [{ exit: 0, result: { stages: { octree: { ok: false } } } }, 'crash'],
    [
      { exit: 0, result: { stages: {}, loggedErrors: [{ stage: 'dem', message: 'Array buffer allocation failed' }] } },
      'oom',
    ],
    [{ exit: 0, result: { stages: { octree: { ok: true } }, loggedErrors: [] } }, 'ok'],
    [{ exit: 1, result: null }, 'crash'],
    [{ exit: 3, result: { error: 'stage match ran on wasm' } }, 'wrong-backend'],
    [{ exit: 1, result: failed('GPU run without the GPU (lost mid-run)') }, 'gpu-lost'],
    [{ exit: 1, result: failed('RangeError: Array buffer allocation failed') }, 'oom'],
  ])('%o is %s', (run, state) => {
    expect(outcomeOf(run).state).toBe(state)
  })
})
