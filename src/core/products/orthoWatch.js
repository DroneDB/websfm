// What an orthophoto on several workers waits for, when nothing moves: one log line that
// names the open operation of each worker and the state of the photos, so that a run that
// stands still says why. It reports, and changes nothing in the run.
//
// Each worker keeps a list of its open operations (createOpenWork) and the page asks for it
// only once the run is quiet, so a run that moves pays for a small entry per operation, the
// time of its last message and one timer. Pure.

import { formatBytes } from '../dense/memBudget.js'

// The run is quiet for this long before the line; the line comes again no sooner than that.
const QUIET_MS = 60_000,
  REPEAT_MS = 300_000,
  CHECK_MS = 10_000

const clock = () => performance.now()

/**
 * A worker's open operations. `during(what, work)` runs `work()` and holds `what` in the
 * list until its promise settles: { kind (KINDS), photo (a map index), blocks() → [sent,
 * written] }. `list()` → [{ kind, photo, blocks, ms }], as a message carries it.
 */
export function createOpenWork({ now = clock } = {}) {
  const open = new Set()
  return {
    async during(what, work) {
      const entry = { what, since: now() }
      open.add(entry)
      try {
        return await work()
      } finally {
        open.delete(entry)
      }
    },
    list: () =>
      [...open].map(({ what, since }) => ({
        kind: what.kind,
        photo: what.photo ?? null,
        blocks: what.blocks?.() ?? null,
        ms: now() - since,
      })),
  }
}

const name = (mi) => `photo ${mi + 1}`
// Each kind of operation in words. `waits`: for another part of the run, not at work itself.
const KINDS = {
  decode: { text: ({ photo }) => `decoding ${name(photo)}` },
  writeCut: { text: ({ photo }) => `writing the temporary file of ${name(photo)}` },
  readCut: { text: ({ photo }) => `reading the temporary file of ${name(photo)}` },
  readMap: { text: ({ photo }) => `reading the depth map of ${name(photo)}` },
  writeBlock: { text: () => 'writing a block' },
  photo: { waits: true, text: ({ photo }, photos) => `waiting for ${name(photo)}${whoseTurn(photo, photos)}` },
  room: { waits: true, text: ({ photo }) => `waiting to hear whether ${name(photo)} fits in memory` },
  writer: {
    waits: true,
    text: ({ blocks: [sent, written] }) => `waiting for the writer (blocks: ${sent} sent, ${written} written)`,
  },
}
function whoseTurn(photo, photos) {
  const by = photos?.decoding.find((d) => d.photo === photo)?.worker
  if (by != null) return ` of worker ${by}`
  return photos?.ready.includes(photo) ? ', which is there' : ', which no worker decodes'
}

const seconds = (ms) => `${Math.round(ms / 1000).toLocaleString('en')} s`
const title = (worker) => (worker === 0 ? 'the writer' : `worker ${worker}`)

// A worker's operations, the same ones told once: "writing a block (3 open, 61 s)".
function openText(open, photos) {
  const same = new Map() // text → [how many, the longest]
  for (const o of open) {
    const text = KINDS[o.kind].text(o, photos)
    const [n, ms] = same.get(text) ?? [0, 0]
    same.set(text, [n + 1, Math.max(ms, o.ms)])
  }
  return [...same].map(([text, [n, ms]]) => `${text} (${n > 1 ? `${n} open, ` : ''}${seconds(ms)})`).join(', ')
}

/**
 * The line. `workers`: [{ worker (0: the writer), quietMs, open (its list; null: it did not
 * answer) }]; `photos`: the broker's state(), or null; `blocks`: { sent, written, of }, or null.
 */
export function describeStandstill({ quietMs, workers, photos = null, blocks = null }) {
  const atWork = workers
    .flatMap(({ worker, open }) => (open ?? []).filter((o) => !KINDS[o.kind].waits).map((o) => ({ ...o, worker })))
    .sort((a, b) => b.ms - a.ms)[0]
  const silent = workers.some((w) => !w.open)
  const head = atWork
    ? `the longest operation still running is ${title(atWork.worker)} ${openText([atWork], photos)}`
    : silent
      ? 'a worker that does not answer is still computing, or has stopped'
      : 'no operation is running, only waits'
  const parts = workers.map(({ worker, quietMs: ms, open }) => {
    const what = !open
      ? `no answer, last heard ${seconds(ms)} ago`
      : openText(open, photos) || `nothing open, last heard ${seconds(ms)} ago`
    return `${title(worker)}: ${what}`
  })
  if (!workers.length) parts.push('no worker has work')
  if (photos) {
    const { asked, decoding, ready, bytes } = photos
    // (a photo its worker names is told already)
    const named = new Set(
      workers.flatMap(({ worker, open }) =>
        (open ?? []).filter((o) => o.kind !== 'photo').map((o) => `${worker}/${o.photo}`),
      ),
    )
    const others = decoding
      .filter((d) => !named.has(`${d.worker}/${d.photo}`))
      .map((d) => `${name(d.photo)} by worker ${d.worker}, ${seconds(d.ms)}`)
      .join('; ')
    parts.push(
      `photos: asked for ${asked.toLocaleString('en')} times, ${decoding.length} being decoded${others && ` (not named above: ${others})`}, ${ready.length} kept, ` +
        `${formatBytes(bytes)} of them in memory`,
    )
  }
  if (blocks) parts.push(`blocks: ${blocks.sent} of ${blocks.of} finished, ${blocks.written} written`)
  return (
    `Orthophoto: nothing has moved for ${seconds(quietMs)}; ${head}. The run goes on; if it stays like this, ` +
    `cancel it and send this line with Report a problem. Now: ${parts.join('; ')}`
  )
}

/**
 * The page's side. `ask(worker)` → a promise of its createOpenWork list; `log(text)`: the line.
 * Between `start()` and `stop()` every sign of life of a worker is told with `moved(worker)`,
 * and its jobs with `job(worker, promise)`. `follow(facts)`: from here on `facts()` gives the
 * line its { photos, blocks }.
 */
export function createOrthoWatch({ ask, log, now = clock }) {
  const jobs = new Map(), // worker → its jobs under way
    heard = new Map() // worker → when it last gave a sign of life
  let timer = null,
    last = 0,
    told = -Infinity,
    facts = () => ({}),
    answers = null // worker → { open, at }, once the run is quiet

  function moved(worker) {
    last = now()
    heard.set(worker, last)
    answers = null
  }
  function askAll() {
    const got = (answers = new Map())
    for (const worker of jobs.keys())
      Promise.resolve(ask(worker)).then(
        (open) => got.set(worker, { open, at: now() }),
        () => {},
      )
  }
  // The workers are asked one check before the line, so what they and the page have to say
  // arrives in between: a sign of life that only waited (the computer slept) is no standstill.
  function check() {
    const t = now()
    if (t - last < QUIET_MS - CHECK_MS || t - told < REPEAT_MS - CHECK_MS) return
    if (!answers) return askAll()
    if (t - last < QUIET_MS || t - told < REPEAT_MS) return
    told = t
    const workers = [...jobs.keys()]
      .sort((a, b) => a - b)
      .map((worker) => {
        const a = answers.get(worker)
        return {
          worker,
          quietMs: t - heard.get(worker),
          open: a?.open?.map((o) => ({ ...o, ms: o.ms + t - a.at })) ?? null,
        }
      })
    answers = null
    log(describeStandstill({ quietMs: t - last, workers, ...facts() }))
  }
  return {
    start() {
      last = now()
      timer ??= setInterval(check, CHECK_MS)
    },
    stop() {
      clearInterval(timer ?? undefined)
      timer = null
    },
    follow: (given) => void (facts = given),
    moved,
    job(worker, work) {
      jobs.set(worker, (jobs.get(worker) ?? 0) + 1)
      moved(worker)
      const over = () => {
        const left = jobs.get(worker) - 1
        if (left) jobs.set(worker, left)
        else jobs.delete(worker)
        moved(worker)
      }
      work.then(over, over)
      return work
    },
  }
}
