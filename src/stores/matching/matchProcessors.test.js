import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMatchProcessors } from './matchProcessors.js'
import { toasts } from '../../composables/useToasts.js'

const start = (options = {}) => {
  const log = vi.fn()
  const pairId = (a, b) => `${a}|${b}`
  const given = { matcher: 'lightglue', pairId, inFlight: () => 1, stopping: () => false, ...options }
  const run = createMatchProcessors({ log, ...given })
  return { run, log, pairs: (...entries) => entries.forEach((e) => run.pair({ status: 'done', onCpu: false, ...e })) }
}
const told = () => toasts.value.map((t) => t.detail.key)
beforeEach(() => (toasts.value = []))

describe('createMatchProcessors', () => {
  it('counts each pair once by the processor that matched it, and no pair that was only kept', () => {
    const { run, pairs, log } = start()
    const pair = { status: 'done', onCpu: true }
    run.pair(pair)
    run.pair(pair) // read again as one that a continued run keeps
    pairs({}, {}, { status: 'error' })
    expect(run.record(null)).toEqual({ backend: 'gpu+wasm', made: { gpu: 2, cpu: 1 } })
    run.close()
    // For a journal that lists some of them yet: those, and the pairs before this part.
    const { run: part, pairs: more } = start({ before: { gpu: 7, cpu: 0 } })
    more({ idA: 'a', idB: 'b' }, { idA: 'a', idB: 'c', onCpu: true }, { idA: 'b', idB: 'c' })
    expect([part.made(['a|c', 'b|c', 'kept|before']), part.made()]).toEqual([
      { gpu: 8, cpu: 1 },
      { gpu: 9, cpu: 1 },
    ])
    expect(log.mock.calls[0][0]).toBe('2 image pairs matched on the GPU, 1 on the CPU')
  })

  it.each([
    [{ backend: 'gpu', fallbacks: 0 }, { gpu: 5, cpu: 0 }, 'gpu'],
    [{ backend: 'gpu', fallbacks: 0 }, { gpu: 0, cpu: 5 }, 'gpu+wasm'],
    [{ backend: 'wasm' }, { gpu: 5, cpu: 0 }, 'gpu+wasm'],
    [{ backend: 'gpu→wasm' }, { gpu: 5, cpu: 0 }, 'gpu→wasm'],
  ])('names both processors of a run continued on the other: %o after %o', (record, before, backend) => {
    const { run, pairs } = start({ matcher: 'bruteforce', before })
    pairs({ onCpu: record.backend === 'wasm' })
    expect(run.record(record).backend).toBe(backend)
    expect(run.made().gpu + run.made().cpu).toBe(6)
  })

  it('says that LightGlue left the GPU in its worker', () => {
    const { run, pairs } = start()
    pairs({}, { onCpu: true, leftGpu: true }, { onCpu: true })
    expect(told()).toEqual(['leftGpu.match.message'])
    expect(run.record(null).backend).toBe('gpu→wasm')
  })

  it.each([
    ['once, after three of its pairs failed in a row', {}, ['error', 'done', 'error', 'error', 'error', 'error'], true],
    ['not for pairs that a Cancel cut off', { stopping: () => true }, ['error', 'error', 'error'], false],
    ['not for another matcher', { matcher: 'lightglue' }, ['error', 'error', 'error'], false],
  ])('says that FlexGlue cannot go on without the GPU: %s', (_, options, ends, said) => {
    const { pairs, log } = start({ matcher: 'flexglue', ...options })
    pairs(...ends.map((status) => ({ status })))
    expect(told()).toEqual(said ? ['leftGpu.flexglue.message'] : [])
    expect(log.mock.calls.map(([, , , opts]) => opts)).toEqual(said ? [{ fallback: true }] : [])
  })
})
