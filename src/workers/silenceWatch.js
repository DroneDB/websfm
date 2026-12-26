// A log line for a worker job that has been silent for a long time. A promise the browser
// never settles leaves a step standing with no CPU use and no error: the line says which
// operation is still waiting. Long computing is silent too, so the words are neutral, and
// nothing in the job changes.
//
// One timer serves every job. It is set only while a job is watched, for the earliest moment
// a line can be due, so a tab in the background is not woken for nothing.

const SILENT_MS = 5 * 60_000,
  REPEAT_MS = 15 * 60_000

const minutes = (ms) => `${Math.round(ms / 60_000).toLocaleString('en')} minutes`
const about = ({ op, worker }) => `The "${op}" operation on compute worker ${worker}`

/**
 * `log(message, level, source)` writes the line. `job(op, worker)` watches a job that was
 * just sent to the worker in that slot. → `heard()` for every message of it that is not its
 * answer, `answered()` for its answer, `end()` when it is over (after an answer, nothing).
 */
export function createSilenceWatch({ log, now = () => performance.now() }) {
  const jobs = new Set()
  let timer = null,
    timerAt = Infinity

  const dueAt = (job) => Math.max(job.heard + SILENT_MS, job.told + REPEAT_MS)

  function disarm() {
    clearTimeout(timer ?? undefined)
    timer = null
    timerAt = Infinity
  }
  function arm(at) {
    if (at >= timerAt) return
    disarm()
    timerAt = at
    timer = setTimeout(check, Math.ceil(at - now()))
    // (in Node the watch alone keeps no process alive; a browser's timer is a number)
    timer.unref?.()
  }
  function check() {
    disarm()
    const t = now()
    let next = Infinity
    for (const job of jobs) {
      if (t >= dueAt(job)) {
        job.told = t
        job.quiet = true
        log(
          `${about(job)} has sent nothing for ${minutes(t - job.heard)}. Long computing sends no messages, so this can be normal.`,
          'info',
          'System',
        )
      }
      next = Math.min(next, dueAt(job))
    }
    if (next < Infinity) arm(next)
  }
  // The second line of a silence that was told: how the job came out of it.
  function broke(job, how) {
    if (!job.quiet) return
    job.quiet = false
    log(`${about(job)} ${how} after ${minutes(now() - job.heard)} of silence.`, 'info', 'System')
  }

  return {
    job(op, worker) {
      const job = { op, worker, heard: now(), told: -Infinity, quiet: false }
      jobs.add(job)
      arm(dueAt(job))
      const over = (how) => {
        if (!jobs.delete(job)) return
        broke(job, how)
        if (!jobs.size) disarm()
      }
      return {
        // (a job's due time only moves later with this: the timer may stay as it is)
        heard() {
          broke(job, 'sent a message again')
          job.heard = now()
        },
        answered: () => over('answered'),
        end: () => over('ended without an answer'),
      }
    },
  }
}
