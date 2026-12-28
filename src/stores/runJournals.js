// Where a run keeps its journal (core/runJournal.js): `save(journal)` and `end(journal)`, which
// ends it with its run.
import * as opfs from '../utils/opfs.js'

/** The journal's own file, as every run has it that a user starts. */
export const journalIn = (projectId) => ({
  save: (journal) => opfs.saveRunJournal(projectId, journal),
  end: (journal) => opfs.deleteRunJournal(projectId, journal.stage, journal),
})
