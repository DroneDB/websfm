import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { memoryDirectory, storageNavigator } from '../../stores/testOpfs.js'
import { startJournal } from '../../core/runJournal.js'
import { discardAllPersistenceFailures, persistenceFailures, retryPersistence } from '../persistence.js'
import { deleteRunJournal, loadRunJournal, loadRunJournals, saveRunJournal } from './runs.js'
import * as base from './base.js'

// Full storage: every write fails while `full` is set. `held`: a write under way.
let full, held
vi.mock('./base.js', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, writeJson: vi.fn(real.writeJson) }
})
const writeJson = base.writeJson.getMockImplementation()
beforeEach(() => {
  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  full = false
  held = null
  base.writeJson.mockImplementation(async (...args) => {
    await held
    if (full) throw new Error('disk full')
    return writeJson(...args)
  })
})
afterEach(() => {
  discardAllPersistenceFailures()
  vi.unstubAllGlobals()
})
let started = 0
const journal = (stage, done = []) => ({
  ...startJournal({ stage, key: 'k', settings: {}, total: 9, phase: 'images', now: new Date(++started) }),
  done,
})

it('Retry does not bring back the journal of a run that has ended, and saves that of one that stopped', async () => {
  const [ended, stopped] = [journal('detect'), journal('depth')]
  full = true
  await expect(saveRunJournal('p', stopped)).rejects.toThrow('disk full')
  await expect(saveRunJournal('p', ended)).rejects.toThrow('disk full')
  full = false
  await deleteRunJournal('p', 'detect')
  expect(persistenceFailures.value.map((f) => f.key)).toEqual(['saveRunJournal:depth:p'])
  await retryPersistence()
  expect((await loadRunJournals('p')).map((j) => j.stage)).toEqual(['depth'])
  // The next run of the stage has a journal of its own.
  await saveRunJournal('p', journal('detect', ['u1']))
  expect(await loadRunJournal('p', 'detect')).toMatchObject({ done: ['u1'] })
})

it('a write under way when its run ends leaves no journal behind', async () => {
  let go
  held = new Promise((resolve) => (go = resolve))
  const j = journal('match')
  const writes = [saveRunJournal('p', j), saveRunJournal('p', { ...j, done: [1] })]
  const gone = deleteRunJournal('p', 'match')
  go()
  await Promise.all([...writes, gone])
  expect(await loadRunJournal('p', 'match')).toBeNull()
})

it('a run that ends after a later one of its stage began leaves the journal of that one', async () => {
  const [first, second] = [journal('detect', ['u1']), journal('detect', ['u2'])]
  await saveRunJournal('p', first)
  await saveRunJournal('p', second)
  await saveRunJournal('p', first)
  await deleteRunJournal('p', 'detect', first)
  expect(await loadRunJournal('p', 'detect')).toMatchObject({ done: ['u2'] })
  await deleteRunJournal('p', 'detect', second)
  expect(await loadRunJournal('p', 'detect')).toBeNull()
})
