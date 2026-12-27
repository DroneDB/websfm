import { describe, expect, it } from 'vitest'
import {
  capacityForWorking,
  createMemLedger,
  heldArrays,
  memoryRefusal,
  planWithReductions,
  stepAllowance,
  withoutBudget,
  workingBytesFor,
} from './memLedger.js'
import { render } from './i18n/index.js'

const GiB = 1024 ** 3

describe('the working memory of a tab budget', () => {
  it.each([
    [5, 2],
    [10, 4],
    [24, 16],
    [32, 24],
    [2.5, 1],
  ])('%d GB holds steps of %d GB, both ways', (capacity, working) => {
    expect(workingBytesFor(capacity * GiB)).toBeCloseTo(working * GiB, 0)
    expect(capacityForWorking(working * GiB)).toBeCloseTo(capacity * GiB, 0)
  })
})

describe('what a step may use', () => {
  const allowance = (memory, held = 0, more = {}) =>
    stepAllowance({ settings: memory, heldBytes: held * GiB, heldPoolBytes: held * GiB, ...more })
  const tab = (gb) => ({ memBudgetBytes: Math.min(12, gb) * GiB, ramBudgetBytes: gb * GiB, memCapacityBytes: gb * GiB })
  // A budget stored as the working memory of a step.
  const step = (gb) => ({ memBudgetBytes: Math.min(12, gb) * GiB, ramBudgetBytes: gb * GiB })

  it.each([
    // memory, held GB → step GB, of it in buffers
    ['an unmarked 2 GB, nothing held', step(2), 0, 2, 2],
    ['an unmarked 4 GB, 3 GB held', step(4), 3, 4, 4],
    ['an unmarked 16 GB, 1 GB held', step(16), 1, 16, 12],
    ['5 GB in all, the project inside its room', tab(5), 2, 2, 2],
    ['5 GB in all, a larger project', tab(5), 3, 1, 1],
    ['10 GB in all', tab(10), 5, 4, 4],
    ['24 GB in all', tab(24), 2, 16, 12],
    // The tab's pool: 16 GB less what stays free and what the project holds in it.
    ['24 GB in all, 6 GB held', tab(24), 6, 16, 8],
    ['an unmarked 16 GB, 8 GB held in buffers', step(16), 8, 16, 6],
  ])('%s', (_, memory, held, ram, buffers) => {
    const a = allowance(memory, held)
    expect(a.ramBytes).toBeCloseTo(ram * GiB, -1)
    expect(a.poolBytes).toBeCloseTo(buffers * GiB, -1)
  })

  // With room, every step gets what it planned with before the tab had one budget: 16 GB,
  // 12 of them in buffers. The project: its dense cloud at 27 bytes a point, and the
  // keypoints and matches kept in memory (0.5 GB).
  it.each([
    ['77 photos, 10.5 M points', 10.5e6],
    ['248 photos, 53 M points', 53e6],
  ])('changes no plan of a project of %s at 16 GB for a step', (_, points) => {
    const held = (points * 27) / GiB + 0.5
    for (const memory of [step(16), tab(24)])
      expect(allowance(memory, held)).toMatchObject({ ramBytes: 16 * GiB, poolBytes: 12 * GiB })
    // Fusion took the project off both, and still does.
    const { ramBytes, poolBytes } = allowance(step(16), held, { heldWithin: true })
    expect([ramBytes, poolBytes]).toEqual([16, 12].map((gb) => Math.round((gb - held) * GiB)))
  })

  it('counts an unmarked value as the working memory: the total is that plus what is held', () => {
    expect(allowance(step(4), 3).capacityBytes).toBe((4 + 3 + 1) * GiB)
  })

  it.each([
    // The GPU's part comes out of the room beside the working memory first.
    ['room for both', tab(10), 0, {}, 4],
    ['the project fills that room', tab(10), 5, {}, 3],
    ['a working part of its own', { ...tab(7), memWorkingBytes: 4 * GiB }, 0, {}, 4],
    ['the same with 1.5 GB held', { ...tab(7), memWorkingBytes: 4 * GiB }, 1.5, {}, 3.5],
    ['an unmarked value has no room beside it', step(4), 1, {}, 3],
    ['no memory left: never 0', tab(5), 30, {}, 0],
  ])('takes 1 GB of GPU memory off: %s', (_, memory, held, more, ram) => {
    const { ramBytes } = allowance(memory, held, { vramBytes: GiB, ...more })
    expect(ramBytes).toBe(Math.max(1, ram * GiB))
  })

  it('takes what is held off an unmarked value for a step that plans beside the project', () => {
    const within = (memory, held, pool) =>
      stepAllowance({ settings: memory, heldBytes: held * GiB, heldPoolBytes: pool * GiB, heldWithin: true })
    expect(within(step(16), 3, 2)).toMatchObject({ ramBytes: 13 * GiB, poolBytes: 10 * GiB })
    expect(within(step(4), 5, 5)).toMatchObject({ ramBytes: 1, poolBytes: 1 })
    // A total has them out of it already.
    expect(within(tab(24), 3, 2)).toMatchObject({ ramBytes: 16 * GiB, poolBytes: 12 * GiB })
  })

  it('has all that is free for a step whose result needs it, by the automatic total under an unmarked value', () => {
    expect(allowance(tab(10), 1.5)).toMatchObject({ ramBytes: 4 * GiB, freeBytes: 7.5 * GiB })
    expect(allowance(tab(5), 30).freeBytes).toBe(1)
    const automatic = { heldWithin: true, automaticBytes: 10 * GiB }
    expect(allowance(step(2), 3, automatic)).toMatchObject({ ramBytes: 1, freeBytes: 6 * GiB })
    expect(allowance(step(2), 30, automatic).freeBytes).toBe(1)
    // The step's own memory where that is more, as far as the computer has it; with no word
    // of the computer the smallest total.
    expect(allowance(step(12), 1, automatic).freeBytes).toBe(11 * GiB)
    const small = { heldWithin: true, automaticBytes: 5 * GiB, reportedBytes: 8 * GiB }
    expect(allowance(step(12), 1, small).freeBytes).toBe(6 * GiB)
    expect(allowance(step(12), 9, small).freeBytes).toBe(1)
    expect(allowance(step(2), 1, small).freeBytes).toBe(3 * GiB)
    expect(allowance(step(2), 1, { heldWithin: true }).freeBytes).toBe(3 * GiB)
  })

  it('keeps the budget out of what a result records', () => {
    expect(withoutBudget({ ...tab(5), depth: 9 })).toEqual({ depth: 9 })
  })
})

describe('a plan that does not fit', () => {
  const plan = (bytes, name) => () => ({ bytes, name })
  const lists = { same: [plan(9, 'fewer workers'), plan(7, 'smaller blocks')], reduced: [plan(3, 'coarser')] }

  it.each([
    ['the plan as asked', 10, 'same', 'fewer workers'],
    ['an equal result first', 8, 'same', 'smaller blocks'],
    ['then a changed one', 5, 'reduced', 'coarser'],
  ])('takes %s', (_, room, kind, name) => {
    expect(planWithReductions(room, lists)).toMatchObject({ ok: true, kind, plan: { name } })
  })

  it('takes blocks before a changed result, and refuses with the smallest plan’s need', () => {
    expect(planWithReductions(5, { ...lists, blocks: [plan(4, 'blocks')] }).kind).toBe('blocks')
    expect(planWithReductions(2, lists)).toEqual({ ok: false, needBytes: 3 })
  })

  it('says what is needed, what there is and what to change', () => {
    expect(render(memoryRefusal('mesh', 3 * GiB, 2 * GiB, 'mesh'))).toBe(
      'Mesh did not start: it needs about 3.0 GB of memory and 2.0 GB is available. Set a Region around part of ' +
        'the scene, or raise the memory budget (Settings, Compute tab).',
    )
  })
})

describe('the ledger', () => {
  it('sums what is held and reserved, and the part in the buffer pool', () => {
    const l = createMemLedger()
    l.hold('clouds', { bytes: 100, pool: 40 })
    l.hold('step', { bytes: 10, vram: 5 })
    expect(l.used()).toBe(115)
    expect(l.get('step')).toEqual({ bytes: 10, pool: 10, vram: 5 })
    l.release('step')
    expect([l.used(), l.peak()]).toEqual([100, 115])
  })

  it('counts the typed arrays of the objects, shared ones outside the pool', () => {
    const shared = new Float32Array(2)
    const held = heldArrays([{ pos: new Float32Array(3), name: 'x' }, { col: shared }, null], (a) => a === shared)
    expect(held).toEqual({ bytes: 20, pool: 12 })
  })

  it('counts a buffer once and whole, whatever arrays are over it', () => {
    const file = new ArrayBuffer(64)
    const source = { pos: new Float32Array(file, 0, 3) }
    const copy = { pos: new Float32Array(file, 0, 3), classification: new Uint8Array(file, 16, 4) }
    const seen = new Set()
    expect(heldArrays([source, copy], undefined, seen)).toEqual({ bytes: 64, pool: 64 })
    expect(heldArrays([copy], undefined, seen)).toEqual({ bytes: 0, pool: 0 })
  })
})
