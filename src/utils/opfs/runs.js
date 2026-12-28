// Run journals (core/runJournal.js): `internal/runs/<stage>.json`, one per long stage
// while it runs. A journal left in a project is a run a dead tab did not finish.
import { persistenceLock, trackPersistence, ignoreMissing } from '../persistence.js'
import { getProjectDir, readJson, writeJson } from './base.js'
import { INTERNAL_DIR, RUNS_DIR } from '../../core/projectLayout.js'

// Without creating it: opening a project must not add an empty runs/. null without one.
async function runsDir(projectId) {
  try {
    const internal = await (await getProjectDir(projectId)).getDirectoryHandle(INTERNAL_DIR)
    return await internal.getDirectoryHandle(RUNS_DIR)
  } catch (error) {
    ignoreMissing(error)
    return null
  }
}

const nameOf = (stage) => {
  if (!/^[a-z][a-z0-9-]*$/.test(String(stage))) throw new Error(`invalid run stage "${stage}"`)
  return `${stage}.json`
}

// A journal belongs to its run, known by its stage and start. Once the run has ended (its
// journal was deleted), nothing writes it again: not a write that was under way, and not one
// that had failed and is done again (Retry, or a move to a folder), which would offer to
// continue a run that is over.
const lastRun = new Map() // project and stage → the run whose journal this tab saved last
const endedRuns = new Set()
const slotOf = (projectId, stage) => `${stage}:${projectId}`

export async function saveRunJournal(projectId, journal) {
  const slot = slotOf(projectId, journal.stage)
  const run = `${slot}:${journal.startedAt}`
  if (journal.startedAt) lastRun.set(slot, run)
  return trackPersistence(`saveRunJournal:${slot}`, () =>
    persistenceLock(`run:${slot}`, async () => {
      if (endedRuns.has(run)) return
      const internal = await (await getProjectDir(projectId, true)).getDirectoryHandle(INTERNAL_DIR, { create: true })
      const dir = await internal.getDirectoryHandle(RUNS_DIR, { create: true })
      await writeJson(dir, nameOf(journal.stage), journal)
    }),
  )
}

export async function loadRunJournal(projectId, stage) {
  const dir = await runsDir(projectId)
  return dir ? ((await readJson(dir, nameOf(stage))) ?? null) : null
}

// Every journal in the project: the runs that stopped without finishing.
export async function loadRunJournals(projectId) {
  const dir = await runsDir(projectId)
  const out = []
  if (!dir) return out
  try {
    for await (const name of dir.keys()) {
      if (!name.endsWith('.json')) continue
      const j = await readJson(dir, name)
      if (j?.stage && `${j.stage}.json` === name) out.push(j)
    }
  } catch {
    /* an unreadable folder holds no journal */
  }
  return out
}

export async function deleteRunJournal(projectId, stage) {
  const slot = slotOf(projectId, stage)
  if (lastRun.has(slot)) endedRuns.add(lastRun.get(slot))
  return trackPersistence(`deleteRunJournal:${slot}`, () =>
    persistenceLock(`run:${slot}`, async () => {
      const dir = await runsDir(projectId)
      await dir?.removeEntry(nameOf(stage)).catch(ignoreMissing)
    }),
  )
}
