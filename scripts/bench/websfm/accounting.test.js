import { describe, it, expect } from 'vitest'
import { accountRun, mergeGpuTimes, octreeStages, stageTiming } from './accounting.js'

const span = (s, e) => ({ startEpochMs: s * 1000, endEpochMs: e * 1000 })

describe('stageTiming', () => {
  it('runs from the first engine span to the last, and counts only the spans', () => {
    expect(stageTiming([span(5, 7), span(2, 3), span(6, 8)], span(0, 20))).toEqual({
      ...span(2, 8),
      engineSeconds: 4,
      engineSpans: [span(2, 3), span(5, 8)],
    })
    // A stage that recorded none does not say how much of the call was the app's.
    expect(stageTiming([], span(1, 4))).toEqual({ ...span(1, 4), engineSeconds: null, engineSpans: null })
    expect(stageTiming([], span(1, 4), { benchOnly: true })).toEqual({
      ...span(1, 4),
      engineSeconds: 0,
      engineSpans: [],
    })
  })
})

describe('octreeStages', () => {
  const build = (name, s, ok) => ({ name, ...span(s, s + 1), ok })

  it('numbers the builds in time order, with the interval of each', () => {
    const stages = octreeStages([{ ...build('c2-y', 5, true), digest: 'd2' }, build('c1-x', 1, true)])
    expect(Object.keys(stages)).toEqual(['octree', 'octree[2]'])
    expect(stages.octree).toMatchObject({ ...span(1, 2), engineSeconds: 1, ok: true, digest: null })
    expect(stages['octree[2]'].digest).toBe('d2')
  })

  it('is a failure when the cloud is left without an octree, built or not', () => {
    expect(octreeStages([build('c1-x', 1, false)], ['c1']).octree).toMatchObject({
      ok: false,
      error: 'the octree build failed',
    })
    expect(octreeStages([build(null, 1, false)], ['c1'])).toMatchObject({ octree: { ok: false } })
    expect(octreeStages([build('c1-x', 1, true)], ['c2'])['octree[2]']).toMatchObject({
      ok: false,
      error: 'the cloud c2 has no octree',
    })
    // Stopped, and built again.
    const again = octreeStages([build('c1-x', 1, false), build('c1-y', 3, true)])
    expect(again.octree).toMatchObject({ ...span(3, 4), ok: true })
    expect(again['octree-stopped']).not.toHaveProperty('ok')
  })
})

describe('accountRun', () => {
  const stage = (s, e, engine = e - s) => ({ ...span(s, e), engineSeconds: engine, engineSpans: [span(s, s + engine)] })

  it('fills the time between stages with gaps, the bench time of the stage before', () => {
    const run = accountRun({ ...span(0, 30), stages: { ingest: stage(2, 10, 6), detect: stage(13, 20) } })
    expect(run.error).toBeNull()
    expect(run.totalSeconds).toBe(30)
    expect(run.gaps.map((g) => [g.seconds, g.after])).toEqual([
      [2, null],
      [3, 'ingest'],
      [10, 'detect'],
    ])
    expect(run.stages).toEqual({ ingest: { benchSeconds: 5 }, detect: { benchSeconds: 10 } })
  })

  it('counts a background stage only where no other stage runs, and marks the overlap', () => {
    const run = accountRun({
      ...span(0, 30),
      stages: { dense: stage(0, 10), dem: stage(12, 20), octree: stage(10, 16) },
      background: ['octree'],
    })
    expect(run.error).toBeNull()
    expect(run.stages.octree).toEqual({ benchSeconds: 0, overlap: true, overlapSeconds: 4, overlaps: ['dem'] })
    expect(run.gaps.map((g) => [g.seconds, g.after])).toEqual([[10, 'dem']])
    // 0-10, 10-16 and 12-20: the 4 s two stages share count once.
    expect(run.engineSeconds).toBe(20)
  })

  it('tells no engine time of a run with a stage that does not tell its own', () => {
    const run = accountRun({
      ...span(0, 10),
      stages: { a: stage(0, 4), b: { ...span(5, 9), engineSeconds: null, engineSpans: null } },
    })
    expect(run.engineSeconds).toBeNull()
    expect(run.stages.b).toEqual({ benchSeconds: null })
  })

  it('says so when stages and gaps do not add up', () => {
    const run = accountRun({ ...span(0, 10), stages: { a: stage(0, 8), b: stage(4, 10) } })
    expect(run.error).toMatch(/add up to 14\.000 s/)
    expect(accountRun({ ...span(0, 10), stages: { a: stage(0, 8), b: stage(7.5, 10) } }).error).toBeNull()
  })
})

describe('mergeGpuTimes', () => {
  const report = (worker, firstMs, lastMs, idleMs) => ({
    worker,
    firstMs,
    lastMs,
    idleMs,
    passes: { 'depth.first.sweep': { count: 2, ms: 5, longestMs: firstMs / 50 } },
    dropped: 0,
  })

  it('adds the passes, and the idle time between the calls of one device', () => {
    expect(mergeGpuTimes([report(0, 100, 110, 1), report(0, 115, 120, 2)])).toEqual({
      gpuPasses: { 'depth.first.sweep': { count: 4, ms: 10, longestMs: 2.3 } },
      gpuIdleMs: 8,
    })
  })

  it('tells no idle time across workers, and nothing when nothing was timed', () => {
    expect(mergeGpuTimes([report(0, 0, 1, 0), report(1, 0, 1, 0)]).gpuIdleMs).toBeNull()
    expect(mergeGpuTimes([])).toEqual({})
  })
})
