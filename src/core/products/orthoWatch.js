// What an orthophoto on several workers waits for, when nothing moves: one log line that
// names the open operation of each worker and the state of the photos, so that a run that
// stands still says why. It reports, and changes nothing in the run.
//
// Each worker keeps a list of its open operations (createOpenWork) and the page asks for it
// only once the run is quiet, so a run that moves pays for a small entry per operation, the
// time of its last message and one timer. Pure.

import { formatBytes } from '../dense/memBudget.js'

// The run is quiet for this long before the line; the line comes again no sooner than that.
// (Where no worker answers at all, they compute, all of them: that may take longer.)
const QUIET_MS = 60_000,
  MUTE_MS = 300_000,
  REPEAT_MS = 300_000,
  CHECK_MS = 10_000

const clock = () => performance.now()

/**
 * A worker's open operations. `during(what, work)` runs `work()` and holds `what` in the
 * list until its promise settles: { kind (KINDS), photo (a map index), block (its place in the
 * ortho), from (a worker), blocks() → [sent, written] }. `list()` → the same with `ms`, how
 * long each is open, as a message carries it.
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
        block: what.block ?? null,
        from: what.from ?? null,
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
  readSurface: { text: () => 'reading the DEM from its file' },
  writeBlock: { text: ({ block }) => `compressing block ${block + 1} for the file` },
  finish: { text: () => 'compressing the coarse levels of the file' },
  preview: { text: () => 'making the preview image' },
  storage: { text: () => 'asking the browser for its free storage' },
  photo: {
    waits: true,
    text: ({ photo }, photos) => `waiting for the page about ${name(photo)}${whoseTurn(photo, photos)}`,
  },
  room: { waits: true, text: ({ photo }) => `waiting for the page about the memory for ${name(photo)}` },
  // (the page has answered: the memory itself comes from the worker that made it)
  cut: { waits: true, text: ({ photo, from }) => `waiting for the memory of ${name(photo)} from worker ${from}` },
  writer: {
    waits: true,
    text: ({ blocks: [sent, written] }) => `waiting for the writer (blocks: ${sent} sent, ${written} written)`,
  },
}
function whoseTurn(photo, photos) {
  const by = photos?.decoding.find((d) => d.photo === photo)?.worker
  if (by != null) return `, which worker ${by} has`
  return photos?.ready.includes(photo) ? ', which is there' : ', which no worker decodes'
}

const seconds = (ms) => `${Math.round(ms / 1000).toLocaleString('en')} s`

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
 * answer) }]; `page`: the page's own list; `photos`: the broker's state(), or null; `blocks`:
 * { sent, written, of }, or null.
 */
export function describeStandstill({ quietMs, workers: pool, page = [], photos = null, blocks = null }) {
  const PAGE = -1
  const title = (worker) =>
    worker === PAGE ? 'the page' : worker ? `worker ${worker}` : pool.length > 1 ? 'the writer' : 'the worker'
  const workers = page.length ? [...pool, { worker: PAGE, quietMs, open: page }] : pool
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
 * line its { photos, blocks }. `during`: createOpenWork's, for what the page itself waits for.
 */
export function createOrthoWatch({ ask, log, now = clock }) {
  const jobs = new Map(), // worker → its jobs under way
    heard = new Map() // worker → when it last gave a sign of life
  let timer = null,
    last = 0,
    told = -Infinity,
    facts = () => ({}),
    answers = null // worker → { open, at }, once the run is quiet
  const page = createOpenWork({ now })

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
    // (an answer that has just come is of a worker that computed until now: it goes on by itself)
    const answered = [...answers.values()].some((a) => t - a.at >= CHECK_MS / 2)
    const mute = jobs.size > 0 && !answered && !page.list().length
    if (t - last < (mute ? MUTE_MS : QUIET_MS) || t - told < REPEAT_MS) return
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
    log(describeStandstill({ quietMs: t - last, workers, page: page.list(), ...facts() }))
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
    during: page.during,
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
