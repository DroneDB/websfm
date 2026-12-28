import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createGpuLeave } from './leftGpu.js'
import { timeFor } from '../core/runTimes.js'
import { shownToasts } from '../composables/toasts.testutil.js'
import { toasts } from '../composables/useToasts.js'

// A run of 100 units a second apart, whose clock the test moves.
function start(options = {}) {
  const at = { ms: 0 }
  const log = vi.fn()
  const leaving = createGpuLeave({ step: 'match', source: 'Matching', log, now: () => at.ms, ...options })
  const said = () =>
    shownToasts.value.map(({ detail: { params } }) => [params.cause.key.split('.').at(-1), params.time.key])
  return { ...leaving, at, log, said }
}
beforeEach(() => (shownToasts.value = []))

describe('createGpuLeave', () => {
  it('says the cause at once, and the time after the units side by side that follow the one that failed', () => {
    const run = start({ enough: () => 4 })
    run.units(20, 100)
    run.leave('gpu-errors')
    run.leave('device-lost')
    expect(run.said()).toEqual([['gpu-errors', 'runTime.unknown']])
    run.at.ms = 1
    run.units(21, 100) // the one that failed, a moment after it said so
    run.at.ms = 1001
    run.units(24, 100) // three: not yet a speed
    expect(run.said()).toHaveLength(1)
    run.at.ms = 2001
    run.units(25, 100)
    run.units(60, 100)
    expect(run.said().slice(1)).toEqual([['gpu-errors', 'runTime.about']])
    // 4 units in 2 s, 75 left.
    expect(toasts.value.at(-1).detail.params.time.params.time.params).toEqual({ n: 40 })
    // On screen the one with the time took the other's place.
    expect(toasts.value).toHaveLength(1)
    // Each as a line that a problem report lists.
    expect(run.log.mock.calls.map(([, level, , opts]) => [level, opts])).toEqual(
      Array(2).fill(['warn', { fallback: true }]),
    )
  })

  it.each([
    ['the speed known before', { cpu: 2 }, 'runTime.about'],
    ['its bound', { cpu: null, atMost: { cpu: 2 } }, 'runTime.atLeast'],
  ])('says the time at once by %s, and no other', (_, rates, time) => {
    const run = start({ timeLeft: (rate, left) => timeFor(rate ? { cpu: rate } : rates, 'cpu', left) })
    run.units(0, 100)
    run.leave('gpu-failed')
    run.at.ms = 1000
    run.units(50, 100)
    expect(run.said()).toEqual([['gpu-failed', time]])
  })

  it('says the time while a unit is left, also where fewer are left than are made side by side', () => {
    const run = start({ enough: () => 8 })
    run.units(96, 100)
    run.leave('gpu-errors')
    run.units(97, 100)
    run.at.ms = 10_000
    run.units(98, 100)
    expect(run.said()).toHaveLength(1)
    run.at.ms = 20_000
    run.units(99, 100)
    expect(run.said().at(-1)).toEqual(['gpu-errors', 'runTime.about'])
  })

  it.each([
    ['by the speed known before', { backTimeLeft: () => ({ seconds: 90 }) }, ['yes']],
    ['else by the first units made there', {}, ['no', 'yes']],
  ])('says once that the run is back on the GPU, and the time left %s', (_, options, known) => {
    const run = start(options)
    const back = () =>
      shownToasts.value.filter((t) => t.detail.key === 'leftGpu.match.back').map((t) => t.detail.params.known)
    run.returned() // never left
    run.units(10, 100)
    run.leave('device-lost')
    run.returned()
    run.returned()
    run.at.ms = 1
    run.units(11, 100)
    run.at.ms = 1001
    run.units(12, 100)
    run.units(13, 100)
    expect(back()).toEqual(known)
    // In the problem report's list, as the leave is.
    expect(run.log.mock.calls.filter(([m]) => /back on the graphics card/.test(m))).toEqual(
      known.map(() => [expect.any(String), 'info', 'Matching', { fallback: true }]),
    )
  })

  it('counts another pass anew, and tells a leave again after the run was back on the GPU', () => {
    const run = start({ enough: () => 2 })
    run.units(98, 100)
    run.leave('device-lost')
    run.at.ms = 1000
    run.units(0, 10)
    run.at.ms = 3000
    run.units(2, 10)
    expect(toasts.value.at(-1).detail.params.time.params.time.params).toEqual({ n: 10 }) // 8 at 1 a second
    run.back()
    run.units(5, 10)
    run.leave('gpu-check')
    expect(run.said().at(-1)).toEqual(['gpu-check', 'runTime.unknown'])
  })
})
