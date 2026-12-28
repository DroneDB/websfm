import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMatchProcessors, keepSide, sidesOf } from './matchProcessors.js'
import { shownToasts as toasts } from '../../composables/toasts.testutil.js'

// A run whose clock the test moves; `pairs` end one after another, the results of those done.
const start = (options = {}) => {
  const log = vi.fn()
  const results = []
  const at = { ms: 0 }
  const given = { matcher: 'lightglue', inFlight: () => 1, stopping: () => false, ...options }
  const run = createMatchProcessors({ log, results: () => results, now: () => at.ms, ...given })
  const pairs = (...entries) =>
    entries.forEach((e) => {
      const entry = { status: 'done', onCpu: false, ...e }
      if (entry.status === 'done') results.push(entry)
      run.pair(entry)
    })
  return { run, log, results, pairs, at }
}
const told = () => toasts.value.map((t) => t.detail.key)
beforeEach(() => (toasts.value = []))

describe('createMatchProcessors', () => {
  it('counts each pair by the processor its result is of, and none that has another run’s result', () => {
    const { run, pairs, results, log } = start()
    pairs({}, {}, { onCpu: true }, { status: 'error' })
    results.push(null, { status: 'done' })
    expect(run.record(null)).toEqual({ backend: 'gpu+wasm', made: { gpu: 2, cpu: 1 } })
    run.close()
    expect(log.mock.calls[0][0]).toBe('2 image pairs matched on the GPU, 1 on the CPU')
    // As the journal keeps them, and a continued run reads them.
    const kept = results.map(() => ({ onCpu: true }))
    kept.forEach((entry, i) => keepSide(entry, sidesOf(results)[i]))
    expect(kept.map((e) => e.onCpu)).toEqual([false, false, true, undefined, undefined])
  })

  it.each([
    [{ backend: 'gpu', fallbacks: 0 }, 'ggg-', 'gpu'],
    [{ backend: 'gpu', fallbacks: 0 }, 'ccc-', 'gpu+wasm'],
    [{ backend: 'wasm' }, 'ggg-', 'gpu+wasm'],
    [{ backend: 'gpu→wasm' }, 'ggg-', 'gpu→wasm'],
  ])('names both processors of a run continued on the other: %o after %o', (record, before, backend) => {
    const { run } = start({ matcher: 'bruteforce', before })
    expect(run.record(record).backend).toBe(backend)
  })

  // As the run does it: a pair ends (`pair`), and an instant later the run says where it is.
  it.each([
    ['a later pair', 40],
    ['the first pair of a continued run', 0],
  ])('says that LightGlue left the GPU in its worker at %s, and the time by the pairs after it', (_, before) => {
    const { run, pairs, at } = start()
    const ends = (done, entry) => {
      pairs(entry)
      at.ms += 1
      run.units(done, 100)
    }
    run.units(10, 100) // kept, or matched by now
    for (let k = 1; k <= before; k++) ends(10 + k, {})
    at.ms += 9000
    ends(11 + before, { onCpu: true, leftGpu: true })
    expect(told()).toEqual(['leftGpu.match.message'])
    expect(toasts.value[0].detail.params.known).toBe('no')
    at.ms += 9999
    ends(12 + before, { onCpu: true })
    ends(13 + before, { onCpu: true })
    expect(told()).toHaveLength(2)
    // 10 s for a pair.
    const minutes = Math.round((10 * (88 - before)) / 60)
    expect(toasts.value[1].detail.params.time.params.time.params).toEqual({ n: minutes })
    expect(run.record(null).backend).toBe(before ? 'gpu→wasm' : 'wasm')
  })

  it('says why LightGlue is without the GPU, where the run was on it before, and that it is back', () => {
    for (const before of ['', 'g']) start({ before }).pairs({ onCpu: true, noGpu: 'no-adapter' }, { onCpu: true })
    expect(toasts.value.map((t) => t.detail.params.cause.key)).toEqual(['leftGpu.cause.no-adapter'])
    const { run, pairs } = start()
    pairs({ onCpu: true, leftGpu: true })
    run.back()
    pairs({})
    expect(run.record(null).backend).toBe('gpu+wasm')
    pairs({ onCpu: true, leftGpu: true })
    expect(told().slice(1)).toEqual(['leftGpu.match.message', 'leftGpu.match.back', 'leftGpu.match.message'])
    // A pass that detects photos again starts on the GPU that the run waited for.
    start({ matcher: 'bruteforce' }).run.back()
    expect(told().at(-1)).toBe('leftGpu.match.back')
    expect(told()).toHaveLength(5)
  })

  it('takes the time after a move from the pairs the CPU matched, not from those the GPU had', () => {
    const { run, pairs, at } = start({ matcher: 'bruteforce', inFlight: () => 8 })
    const ends = (done, onCpu, ms) => {
      pairs({ status: 'done', onCpu })
      at.ms += ms
      run.units(done, 100)
    }
    run.units(10, 100)
    run.leave('cpu-faster')
    // 32 pairs that the GPU had in flight end at once, then the CPU's, one each second.
    for (let done = 11; done <= 42; done++) ends(done, false, 1)
    expect(toasts.value.map((t) => t.detail.params.known)).toEqual(['no'])
    for (let done = 43; done <= 50; done++) ends(done, true, 1000)
    expect(toasts.value.map((t) => t.detail.params.known)).toEqual(['no', 'yes'])
    // 50 pairs left, at one a second: 50 s.
    expect(toasts.value[1].detail.params.time.params.time.params).toEqual({ n: 50 })
  })

  it('says no time once the run is cancelled, whose pairs in flight end at once', () => {
    let cancelled = false
    const { run, at } = start({ matcher: 'bruteforce', inFlight: () => 4, stopping: () => cancelled })
    run.units(20, 100)
    run.leave('gpu-errors')
    run.units(21, 100)
    cancelled = true
    at.ms = 5
    for (let done = 22; done <= 30; done++) run.units(done, 100)
    expect(toasts.value.map((t) => t.detail.params.known)).toEqual(['no'])
  })

  const lost = { status: 'error', gpuFailed: true }
  const unreadable = { status: 'error', gpuFailed: false }
  it.each([
    ['once, after three of its pairs failed in a row', {}, [lost, {}, lost, lost, lost, lost], true],
    ['with others between them that failed for another reason', {}, [lost, unreadable, lost, lost], true],
    ['not for the pairs of a photo that cannot be read', {}, [unreadable, unreadable, unreadable, lost, lost], false],
    ['not for pairs that a Cancel cut off', { stopping: () => true }, [lost, lost, lost], false],
    ['not for another matcher', { matcher: 'lightglue' }, [lost, lost, lost], false],
  ])('says that FlexGlue cannot go on without the GPU: %s', (_, options, ends, said) => {
    const { pairs, log } = start({ matcher: 'flexglue', ...options })
    pairs(...ends)
    expect(told()).toEqual(said ? ['leftGpu.flexglue.message'] : [])
    expect(log.mock.calls.map(([, , , opts]) => opts)).toEqual(said ? [{ fallback: true }] : [])
  })
})
