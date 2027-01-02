import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { useLog } from '../composables/useLog.js'
import { fakeLocks } from '../utils/webLocks.testutil.js'

// A stand-in Worker: records what the pool does with it, never answers.
const made = []
class FakeWorker {
  constructor() {
    this.dead = false
    this.sent = []
    made.push(this)
  }
  postMessage(msg) {
    this.sent.push(msg)
  }
  terminate() {
    this.dead = true
  }
}

let client
beforeAll(async () => {
  vi.stubGlobal('Worker', FakeWorker)
  client = await import('./computeClient.js')
})

describe('releaseIdleWorkers', () => {
  it('keeps the slots it is told to and gives every other slot a fresh worker', async () => {
    // A job pinned to the GPU match slot creates the pool and stays pending (the fake
    // never answers).
    const job = client.matchGpuBegin({})
    job.catch(() => {})
    const pool = made.slice()
    expect(pool.length).toBe(client.POOL_SIZE)
    if (client.POOL_SIZE === 1) return
    const busy = client.GPU_MATCH_WORKER
    // Replacing the busy slot would cancel its job: refused, nothing terminated.
    expect(client.releaseIdleWorkers({ keep: [busy === 0 ? 1 : 0] })).toBe(false)
    expect(pool.some((w) => w.dead)).toBe(false)
    // Keeping it: every other slot is terminated and replaced, the kept one untouched.
    expect(client.releaseIdleWorkers({ keep: [busy] })).toBe(true)
    pool.forEach((w, i) => expect(w.dead).toBe(i !== busy))
    expect(made.length).toBe(2 * client.POOL_SIZE - 1)
    // Without `keep`, a pending job still blocks the whole release.
    expect(client.releaseIdleWorkers()).toBe(false)
  })

  it('recycles one slot only when nothing is pending on it', () => {
    if (client.POOL_SIZE === 1) return
    const busy = client.GPU_MATCH_WORKER
    const idle = busy === 0 ? 1 : 0
    const dead = () => made.filter((w) => w.dead).length
    const [n0, d0] = [made.length, dead()]
    // The pending GPU job from above still sits on `busy`: refused, nothing changes.
    expect(client.recycleWorker(busy)).toBe(false)
    expect([made.length, dead()]).toEqual([n0, d0])
    // An idle slot: its worker goes, one fresh worker takes its place.
    expect(client.recycleWorker(idle)).toBe(true)
    expect([made.length, dead()]).toEqual([n0 + 1, d0 + 1])
  })
})

describe('the spare worker', () => {
  it('stands beside the pool for the calls that name it, until the pool is next released', () => {
    const { pool, jobs } = poolWithJobs([{ worker: client.SPARE_WORKER }])
    // The pool, and the spare after it, which has the job.
    expect(pool.length).toBe(client.POOL_SIZE + 1)
    const spare = pool[client.POOL_SIZE]
    expect(spare.sent.length).toBe(1)
    reply(spare)
    // Calls that name none take turns over the pool alone.
    for (let k = 0; k <= client.POOL_SIZE; k++) client.buildLod({}).catch(() => {})
    expect(spare.sent.length).toBe(1)
    for (const w of pool) for (let k = 0; k < w.sent.length; k++) reply(w, k)
    const n = made.length
    expect(client.releaseIdleWorkers({ keep: [0] })).toBe(true)
    expect(spare.dead).toBe(true)
    expect(made.length).toBe(n + client.POOL_SIZE - 1)
    return Promise.all(jobs)
  })

  it('is made fresh when recycled, and is gone once its job is cancelled', async () => {
    const { pool, jobs } = poolWithJobs([{ worker: client.SPARE_WORKER }])
    const first = pool[client.POOL_SIZE]
    reply(first)
    await Promise.all(jobs)
    // A heap it grew must not stay from one solve to the next.
    expect(client.recycleWorker(client.SPARE_WORKER)).toBe(true)
    expect(first.dead).toBe(true)
    const job = client.buildLod({}, { worker: client.SPARE_WORKER }).catch((e) => e)
    const second = made.find((w) => !w.dead && w.sent.length)
    expect(second).not.toBe(first)
    const n = made.length
    client.cancelRun()
    await job
    expect(second.dead).toBe(true)
    expect(made.length).toBe(n)
    // The empty place is no worker for the calls that name none.
    for (let k = 0; k <= client.POOL_SIZE; k++) client.buildLod({}).catch(() => {})
    expect(made.length).toBe(n)
    client.terminateAll('reset for this test')
  })
})

// The workers of a pool that has a job on the slots named (pinned calls), and no other.
function poolWithJobs(slots) {
  client.terminateAll('reset for this test')
  const before = made.length
  const jobs = slots.map(({ worker, signal }) => client.buildLod({}, { worker, signal }).catch((e) => e))
  return { pool: made.slice(before), jobs }
}
const reply = (w, k = 0, answer = { ok: true, result: 'done' }) =>
  w.onmessage({ target: w, data: { id: w.sent[k].id, ...answer } })
// A given-up job's answer, its files closed.
const stopped = { ok: false, error: 'sorting points into chunks: aborted' }

it('passes on the code of the error a job failed with', async () => {
  const { pool, jobs } = poolWithJobs([{ worker: 0 }])
  const w = pool[0]
  w.onmessage({ data: { id: w.sent[0].id, ok: false, error: 'gone', errorCode: 'no-embedding' } })
  expect(await jobs[0]).toMatchObject({ message: 'gone', code: 'no-embedding' })
  client.terminateAll('reset for this test')
})

describe('a job that is silent for long', () => {
  const MIN = 60_000
  const { entries, clear } = useLog()
  const lines = () => entries.value.map((e) => e.message)
  const pass = (minutes) => vi.advanceTimersByTime(minutes * MIN)
  // (the log's own notification timer is over within a moment)
  const timers = () => {
    vi.advanceTimersByTime(100)
    return vi.getTimerCount()
  }
  const say = (w, data) => w.onmessage({ data: { id: w.sent[0].id, ...data } })
  beforeEach(() => {
    client.terminateAll('reset for this test')
    client.resetRun()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    clear()
  })
  afterEach(() => {
    client.terminateAll('reset for this test')
    vi.useRealTimers()
  })

  it('is told once after five minutes, again after fifteen more, and once more when it answers', async () => {
    const { pool, jobs } = poolWithJobs([{ worker: 0 }])
    pass(4.9)
    expect(lines()).toEqual([])
    pass(0.1)
    expect(entries.value).toMatchObject([{ level: 'info', source: 'System' }])
    expect(lines()).toEqual([
      'The "buildLod" operation on compute worker 0 has sent nothing for 5 minutes. ' +
        'Long computing sends no messages, so this can be normal.',
    ])
    pass(14.9)
    expect(lines()).toHaveLength(1)
    pass(0.1)
    expect(lines()[1]).toMatch(/has sent nothing for 20 minutes/)
    pass(1)
    reply(pool[0])
    await jobs[0]
    expect(lines().slice(2)).toEqual([
      'The "buildLod" operation on compute worker 0 answered after 21 minutes of silence.',
    ])
    expect(timers()).toBe(0)
  })

  it('is not told while it talks, and no timer is left once it answered', async () => {
    const { pool, jobs } = poolWithJobs([{ worker: 0 }])
    for (let k = 0; k < 10; k++) {
      pass(4)
      say(pool[0], { ev: 'progress', args: [] })
    }
    reply(pool[0])
    await jobs[0]
    expect(lines()).toEqual([])
    expect(timers()).toBe(0)
  })

  it('is told that it speaks again, and no sooner than after fifteen minutes that it is silent again', () => {
    const { pool } = poolWithJobs([{ worker: 0 }])
    pass(7)
    say(pool[0], { ev: 'log', args: ['a line'] })
    expect(lines()[1]).toBe(
      'The "buildLod" operation on compute worker 0 sent a message again after 7 minutes of silence.',
    )
    pass(12.9)
    expect(lines()).toHaveLength(2)
    pass(0.1)
    expect(lines()[2]).toMatch(/has sent nothing for 13 minutes/)
  })

  it('has one timer for every job, and leaves nothing behind when its worker is ended or crashes', async () => {
    const ways = {
      crash: (w) => w.onerror({ message: 'out of memory' }),
      trap: (w) => say(w, { ok: false, error: 'unreachable', fatal: true }),
      cancel: () => client.cancelRun(),
      reset: () => client.terminateAll(),
    }
    for (const [way, end] of Object.entries(ways)) {
      clear()
      const { pool, jobs } = poolWithJobs([{ worker: 0 }, { worker: 0 }])
      expect([way, timers()]).toEqual([way, 1])
      pass(6)
      expect([way, lines().length]).toEqual([way, 2])
      end(pool[0])
      await Promise.all(jobs)
      expect([way, lines().length]).toEqual([way, 4])
      expect([way, timers()]).toEqual([way, 0])
    }
    expect(lines().at(-1)).toBe(
      'The "buildLod" operation on compute worker 0 ended without an answer after 6 minutes of silence.',
    )
  })

  it("is left to the orthophoto's own watch where that one covers it", () => {
    client.orthoPlan({}, { worker: 0 }).catch(() => {})
    client.orthoCogAdd({ rgba: new Uint8Array(4) }, { worker: 0 }).catch(() => {})
    expect(timers()).toBe(0)
    pass(30)
    expect(lines()).toEqual([])
  })
})

describe('endIdleWorkers', () => {
  it('ends every slot with no job while another works, and a later call gets a fresh one', async () => {
    const { pool, jobs } = poolWithJobs([{ worker: 0 }])
    expect(client.endIdleWorkers()).toBe(client.POOL_SIZE - 1)
    pool.forEach((w, i) => expect(w.dead).toBe(i !== 0))
    const n = made.length
    client.buildLod({}, { worker: 1 }).catch(() => {})
    if (client.POOL_SIZE > 1) expect(made.length).toBe(n + 1)
    reply(pool[0])
    expect(await jobs[0]).toBe('done')
  })
})

describe('endIdleWorkers for the memory of the GPU', () => {
  it('ends only the idle workers that have said they hold a device', async () => {
    if (client.POOL_SIZE < 2) return
    const { pool, jobs } = poolWithJobs([{ worker: 0 }, { worker: 1 }])
    reply(pool[0], 0, { ok: true, result: 'done', gpu: true })
    reply(pool[1], 0, { ok: true, result: 'done', gpu: false })
    await Promise.all(jobs)
    expect(client.endIdleWorkers({ gpuOnly: true })).toBe(1)
    pool.forEach((w, i) => expect(w.dead).toBe(i === 0))
  })

  it.each([
    [
      'an answer to a job that is no longer waited for',
      (w) => {
        reply(w)
        reply(w, 0, { ok: true, gpu: true })
      },
    ],
    [
      'a job it could not read',
      (w) => {
        w.onmessage({ target: w, data: { messageError: true } })
        reply(w, 0, { ok: true, gpu: true })
      },
    ],
    ['an answer that could not be read', (w) => w.onmessageerror()],
  ])('counts a worker as holding one after %s', async (_, happens) => {
    const { pool, jobs } = poolWithJobs([{ worker: 0 }])
    happens(pool[0])
    await Promise.all(jobs)
    expect(client.endIdleWorkers({ gpuOnly: true })).toBe(1)
    expect(pool[0].dead).toBe(true)
  })
})

describe('endIdleWorkers of a run that is over', () => {
  it('takes a worker that is still at a job out of the pool, and ends it once its last one settles', async () => {
    const { pool, jobs } = poolWithJobs([{ worker: 0 }, { worker: 0 }])
    expect(client.endIdleWorkers({ busyToo: true })).toBe(client.POOL_SIZE)
    pool.forEach((w, i) => expect(w.dead).toBe(i !== 0))
    // The slot has a new worker for what comes next.
    client.buildLod({}, { worker: 0 }).catch(() => {})
    expect(pool[0].sent).toHaveLength(2)
    expect(made.at(-1).sent).toHaveLength(1)
    reply(pool[0], 0)
    expect(await jobs[0]).toBe('done')
    expect(pool[0].dead).toBe(false)
    reply(pool[0], 1)
    expect(await jobs[1]).toBe('done')
    expect(pool[0].dead).toBe(true)
    expect(made.at(-1).dead).toBe(false)
  })

  it('leaves the slots that it is to keep as they are', () => {
    const { pool } = poolWithJobs([{ worker: 1 }])
    client.endIdleWorkers({ keep: [0], busyToo: true })
    pool.forEach((w, i) => expect(w.dead).toBe(i > 1))
  })

  it('ends such a worker with a cancel, or with the signal its job is given up by', async () => {
    for (const end of ['cancel', 'signal', 'reset']) {
      const stop = new AbortController()
      const { pool, jobs } = poolWithJobs([{ worker: 0, signal: stop.signal }])
      client.endIdleWorkers({ busyToo: true })
      expect(pool[0].dead).toBe(false)
      if (end === 'cancel') client.cancelRun()
      else if (end === 'signal') {
        stop.abort()
        expect(pool[0].dead).toBe(false)
        reply(pool[0], 0, stopped)
      } else client.terminateAll()
      expect([end, pool[0].dead]).toEqual([end, true])
      expect((await jobs[0]).name).toBe('AbortError')
    }
  })
})

describe('a call given up by its signal', () => {
  // The files of the job are closed when it answers, and not before.
  it('rejects with the answer of its worker, told to stop it, which then ends', async () => {
    const stop = new AbortController()
    const { pool, jobs } = poolWithJobs([{ worker: 0, signal: stop.signal }])
    const settled = vi.fn()
    jobs[0].then(settled)
    stop.abort()
    await Promise.resolve()
    expect(pool[0].sent.at(-1)).toEqual({ stop: pool[0].sent[0].id })
    expect([pool[0].dead, settled.mock.calls.length]).toEqual([false, 0])
    reply(pool[0], 0, stopped)
    expect((await jobs[0]).name).toBe('AbortError')
    expect(pool[0].dead).toBe(true)
  })

  it('leaves the other jobs of its worker alone, which ends after them', async () => {
    const stop = new AbortController()
    const { pool, jobs } = poolWithJobs([{ worker: 0, signal: stop.signal }, { worker: 0 }])
    stop.abort()
    reply(pool[0], 0, stopped)
    expect((await jobs[0]).name).toBe('AbortError')
    expect(pool[0].dead).toBe(false)
    reply(pool[0], 1)
    expect(await jobs[1]).toBe('done')
    expect(pool[0].dead).toBe(true)
  })

  it('is ended with its worker when it never answers, but not while another job runs there', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const stop = new AbortController()
      const { pool, jobs } = poolWithJobs([{ worker: 0, signal: stop.signal }, { worker: 0 }])
      stop.abort()
      vi.runOnlyPendingTimers()
      expect(pool[0].dead).toBe(false)
      reply(pool[0], 1)
      vi.runOnlyPendingTimers()
      expect(pool[0].dead).toBe(true)
      expect(client.isWorkerCrash(await jobs[0])).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('posts nothing once given up', async () => {
    const stop = new AbortController()
    stop.abort()
    const { jobs } = poolWithJobs([{ worker: 0, signal: stop.signal }])
    expect((await jobs[0]).name).toBe('AbortError')
  })
})

describe('the first job after a threaded mesh solve', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal('Worker', FakeWorker)
  })

  it.each([
    ['cancelled', () => client.cancelRun()],
    ['done', (w) => reply(w)],
  ])('goes to its worker once the workers of a solve that is %s have ended', async (_, end) => {
    vi.stubGlobal('navigator', { ...navigator, locks: fakeLocks() })
    client.terminateAll('reset for this test')
    const before = made.length
    const solve = client.meshTile({ task: {} }, { worker: 0 }).catch((e) => e)
    const pool = made.slice(before)
    // Its solver and threads share the lock the job names, until the browser has ended them.
    let gone
    navigator.locks.request(`websfm:${pool[0].sent[0].args[0].lock}`, { mode: 'shared' }, () => {
      return new Promise((resolve) => (gone = resolve))
    })
    const sent = (op) =>
      made
        .slice(before)
        .flatMap((w) => w.sent)
        .filter((m) => m.op === op).length
    const during = client.imageQuality('during').catch((e) => e)
    expect(sent('imageQuality')).toBe(1) // nothing waits for a solve that runs
    end(pool[0])
    await solve
    const colours = client.meshFinish({}, { worker: 0 }).catch((e) => e)
    client.buildPyramid('photo').catch(() => {})
    const next = client.demTool({}, {}).catch((e) => e)
    const given = client.demTool({}, {}).catch((e) => e)
    await navigator.locks.request('another', () => {})
    expect([sent('meshFinish'), sent('buildPyramid'), sent('demTool')]).toEqual([0, 1, 0])
    gone()
    await vi.waitFor(() => expect(sent('demTool')).toBe(2))
    client.terminateAll('reset for this test')
    await Promise.all([during, colours, next, given])
  })

  it('is not sent when it is cancelled before that', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: fakeLocks() })
    client.terminateAll('reset for this test')
    client.meshTile({ task: {} }, { worker: 0 }).catch(() => {})
    const { lock } = made.flatMap((w) => w.sent).findLast((m) => m.op === 'meshTile').args[0]
    let gone
    navigator.locks.request(`websfm:${lock}`, () => new Promise((resolve) => (gone = resolve)))
    client.cancelRun()
    const from = made.length
    const next = client.demTool({}, {}).catch((e) => e)
    client.cancelRun()
    expect((await next).name).toBe('AbortError')
    gone()
    await navigator.locks.request(`websfm:${lock}`, () => {})
    expect(made.slice(from - client.POOL_SIZE).flatMap((w) => w.sent)).toEqual([])
  })
})

describe('a worker whose WebAssembly trapped', () => {
  it('is replaced, its other jobs fail, and the next call goes to a fresh worker', async () => {
    client.terminateAll('reset for this test')
    // Two jobs pinned to the GPU match slot; the first traps.
    const a = client.matchGpuBegin({}).catch((e) => e)
    const b = client.matchGpuBegin({}).catch((e) => e)
    const w = made.at(-client.POOL_SIZE + client.GPU_MATCH_WORKER)
    expect(w.sent).toHaveLength(2)
    w.onmessage({ data: { id: w.sent[0].id, ok: false, error: 'RuntimeError: unreachable', fatal: true } })
    expect((await a).message).toContain('unreachable')
    expect((await b).message).toMatch(/restarted/)
    expect(w.dead).toBe(true)
    // The next call on the slot is posted to a fresh worker.
    client.matchGpuBegin({}).catch(() => {})
    const fresh = made.at(-1)
    expect(fresh).not.toBe(w)
    expect(fresh.sent).toHaveLength(1)
  })
})

describe('cancelRun', () => {
  it('resets only the workers running the run, and rejects its jobs as a cancel', async () => {
    client.terminateAll('reset for this test')
    if (client.POOL_SIZE === 1) return
    // A run job pinned to slot 0, and background work (a DEM window for the map) beside it.
    const run = client.matchGpuBegin({}).catch((e) => e)
    const pool = made.slice(-client.POOL_SIZE)
    let bgDone = false
    client.readDemWindow({}).then(
      () => (bgDone = true),
      () => (bgDone = 'rejected'),
    )
    const bgWorker = pool.find((w) => w.sent.some((m) => m.op === 'readDemWindow'))
    expect(bgWorker).not.toBe(pool[client.GPU_MATCH_WORKER])
    expect(client.cancelRun('matching cancelled')).toBe(1)
    const err = await run
    expect(err.name).toBe('AbortError')
    expect(client.isAbort(err)).toBe(true)
    expect(pool[client.GPU_MATCH_WORKER].dead).toBe(true)
    // The background job's worker runs on, its job still pending.
    expect(bgWorker.dead).toBe(false)
    await Promise.resolve()
    expect(bgDone).toBe(false)
  })

  it('ends them only once the files a run writes are closed, but gives its jobs up at once', async () => {
    for (const end of [client.cancelRun, client.terminateAll]) {
      const { pool, jobs } = poolWithJobs([{ worker: 0 }])
      let close
      const files = new Promise((resolve) => (close = resolve))
      const settled = client.endWorkersAfter(() => files)
      end()
      expect((await jobs[0]).name).toBe('AbortError')
      expect(pool[0].dead).toBe(false)
      close()
      await vi.waitFor(() => expect(pool[0].dead).toBe(true))
      settled()
    }
  })

  it('leaves alone a job that is called as background work, and lets the next one of it through', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    // An octree build runs in the background for a new cloud, and in the foreground for
    // an import: the call says which.
    client.buildLod({}, { worker: 0, background: true }).catch(() => {})
    const w = made.at(-client.POOL_SIZE)
    expect(client.stopRun('DEM cancelled')).toBe(0)
    expect(w.dead).toBe(false)
    client.buildLodChunk({}, { worker: 0, background: true }).catch(() => {})
    expect(w.sent.map((m) => m.op)).toEqual(['buildLod', 'buildLodChunk'])
    client.resetRun()
    client.buildLod({}, { worker: 0 }).catch(() => {})
    expect(client.cancelRun('import cancelled')).toBe(1)
    client.terminateAll('reset for this test')
  })
})

describe("stopRun (a run's Cancel button)", () => {
  it('refuses the next job of a run that had none in flight, once, as a cancel', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    // Nothing in flight (the run is reading files): no slot reset, the next job refused.
    expect(client.stopRun('reconstruction cancelled')).toBe(0)
    const err = await client.matchGpuBegin({}).catch((e) => e)
    expect(client.isAbort(err)).toBe(true)
    expect(err.message).toBe('reconstruction cancelled')
    // Once: the clean-up after it reaches the workers.
    const sent = made.flatMap((w) => w.sent).length
    client.matchGpuBegin({}).catch(() => {})
    expect(made.flatMap((w) => w.sent).length).toBe(sent + 1)
    client.terminateAll('reset for this test')
  })

  it('ends a GPU match run after a Cancel without taking the refusal of the next job', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    const before = made.length
    // No pool, so nothing is held: none is started for it.
    expect(await client.matchGpuEnd({}, { cancelled: true })).toBeNull()
    expect(made.length).toBe(before)
    client.matchGpuBegin({}).catch(() => {})
    const w = made.at(-client.POOL_SIZE + client.GPU_MATCH_WORKER)
    reply(w)
    expect(client.stopRun('matching cancelled')).toBe(0)
    client.matchGpuEnd({}, { cancelled: true }).catch(() => {})
    expect(w.sent.at(-1).op).toBe('matchGpuEnd')
    expect(client.isAbort(await client.matchGpuBegin({}).catch((e) => e))).toBe(true)
    client.terminateAll('reset for this test')
  })

  it('does not refuse background work, nor anything after the run ended', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    client.stopRun('cancelled')
    const sent = made.flatMap((w) => w.sent).length
    client.readDemWindow({}).catch(() => {})
    expect(made.flatMap((w) => w.sent).length).toBe(sent + 1)
    client.resetRun()
    client.matchGpuBegin({}).catch(() => {})
    expect(made.flatMap((w) => w.sent).length).toBe(sent + 2)
    client.terminateAll('reset for this test')
  })

  it("aborts the run's signal, which its checkpoints throw, until the next run", () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    const signal = client.runSignal()
    expect(signal.aborted).toBe(false)
    expect(() => client.throwIfCancelled()).not.toThrow()
    let heard = 0
    signal.addEventListener('abort', () => heard++)
    client.stopRun('depth maps cancelled')
    expect(signal.aborted).toBe(true)
    expect(heard).toBe(1)
    const err = (() => {
      try {
        client.throwIfCancelled()
      } catch (e) {
        return e
      }
    })()
    expect(client.isAbort(err)).toBe(true)
    expect(err.message).toBe('depth maps cancelled')
    // Every later checkpoint of the same run throws too (the latch on jobs is once).
    expect(() => client.throwIfCancelled()).toThrow('depth maps cancelled')
    // The next run has a fresh token.
    client.resetRun()
    expect(client.runSignal()).not.toBe(signal)
    expect(client.runSignal().aborted).toBe(false)
    expect(() => client.throwIfCancelled()).not.toThrow()
    // A committed run is not aborted by a late Cancel.
    client.commitRun()
    client.stopRun('cancelled')
    expect(client.runSignal().aborted).toBe(false)
    expect(() => client.throwIfCancelled()).not.toThrow()
    client.resetRun()
    client.terminateAll('reset for this test')
  })

  it('leaves a committed run alone, and an internal cancelRun never refuses a job', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    client.commitRun()
    expect(client.runCommitted()).toBe(true)
    client.stopRun('cancelled')
    let sent = made.flatMap((w) => w.sent).length
    client.matchGpuBegin({}).catch(() => {})
    expect(made.flatMap((w) => w.sent).length).toBe(sent + 1)
    client.terminateAll('reset for this test')
    client.resetRun()
    expect(client.runCommitted()).toBe(false)
    // A failed slab ends its siblings (cancelRun) and the run goes on with the next job.
    client.cancelRun('fusion stopped: another slab failed')
    sent = made.flatMap((w) => w.sent).length
    client.matchGpuBegin({}).catch(() => {})
    expect(made.flatMap((w) => w.sent).length).toBe(sent + 1)
    client.terminateAll('reset for this test')
  })
})

describe('a worker that errors', () => {
  it('is respawned on its next call, at most three times in a row, then calls fail with the cause', async () => {
    client.terminateAll('reset for this test')
    const job = client.matchGpuBegin({}).catch((e) => e)
    const slot = client.GPU_MATCH_WORKER
    let w = made.at(-client.POOL_SIZE + slot)
    for (let k = 0; k < 3; k++) {
      if (k) w = made.at(-1)
      w.onerror({ message: 'module script failed' })
      expect(w.dead).toBe(true)
      const n = made.length
      if (k < 2) {
        // Nothing respawns by itself; the next call to the slot does.
        client.matchGpuBegin({}).catch(() => {})
        expect(made.length).toBe(n + 1)
      }
    }
    expect((await job).message).toBe('module script failed')
    await expect(client.matchGpuBegin({})).rejects.toThrow(/failed 3 times in a row \(module script failed\)/)
    expect(slot).toBe(0)
  })

  it('leaves a slot that gave up out of the unpinned calls while another worker lives', async () => {
    if (client.POOL_SIZE === 1) return
    // Slot 0 failed three times in a row (above): it holds no worker and no job, so it
    // looked the least loaded and took every other call, which then failed.
    const results = await Promise.all(
      Array.from({ length: 2 * client.POOL_SIZE }, () => {
        const job = client.readDemWindow({})
        const sent = new Promise((r) => setTimeout(() => r('sent'), 0))
        return Promise.race([
          job.then(
            () => 'answered',
            (e) => e.message,
          ),
          sent,
        ])
      }),
    )
    expect(results.filter((r) => /failed 3 times/.test(r))).toEqual([])
    client.terminateAll('reset for this test')
  })

  it('fails its jobs when a reply cannot be read, instead of leaving them pending', async () => {
    client.terminateAll('reset for this test')
    const job = client.matchGpuBegin({}).catch((e) => e)
    made.at(-client.POOL_SIZE + client.GPU_MATCH_WORKER).onmessageerror()
    expect((await job).message).toMatch(/could not be read/)
  })
})

describe('a worker that never loads', () => {
  it('is reported as a load failure, a crash after it answered is not', async () => {
    client.terminateAll('reset for this test')
    const seen = []
    const off = client.onWorkerLoadError((m) => seen.push(m))
    client.matchGpuBegin({}).catch(() => {})
    const w = made.at(-client.POOL_SIZE + client.GPU_MATCH_WORKER)
    w.onerror({ message: 'Failed to fetch module' })
    expect(seen).toEqual(['Failed to fetch module'])
    // A worker that answered once and then errors is a crash, not a stale file.
    const job = client.matchGpuBegin({}).catch(() => {})
    const w2 = made.at(-1)
    w2.onmessage({ data: { id: w2.sent[0].id, ok: true, result: {} } })
    await job
    w2.onerror({ message: 'out of memory' })
    expect(seen).toHaveLength(1)
    off()
  })
})

describe('the backend of a run of learned models', () => {
  const first = () => made.at(-client.POOL_SIZE)
  const argsOf = (w) => w.sent.at(-1).args.at(-1)
  const answer = (w, result) => w.onmessage({ data: { id: w.sent.at(-1).id, ok: true, result } })

  it('is decided by the first answer, for a worker that takes over too, and anew for the next run', async () => {
    client.terminateAll('reset for this test')
    client.resetRun()
    const photo = client.detectKeypoints('a', { detector: 'aliked' })
    const w = first()
    const { runId, runBackend } = argsOf(w)
    expect(runBackend).toBeUndefined()
    answer(w, { runBackend: 'wasm' })
    await photo

    client.recycleWorker(0)
    const pair = client.matchLightGlue({ useGpu: true })
    expect(argsOf(made.at(-1))).toEqual({ useGpu: true, runId, runBackend: 'wasm' })

    client.resetRun()
    // An answer that belongs to the run before decides nothing for this one.
    answer(made.at(-1), { runBackend: 'wasm' })
    await pair
    client.matchLightGlue({}).catch(() => {})
    expect(argsOf(made.at(-1))).toEqual({ runId: runId + 1, runBackend: undefined })
    client.terminateAll('reset for this test')
  })

  it('goes to the CPU for the rest of the run once its GPU failed', async () => {
    client.resetRun()
    for (const runBackend of ['webgpu', 'wasm', 'webgpu']) {
      const pair = client.matchLightGlue({})
      const w = made.findLast((m) => m.sent.length)
      answer(w, { runBackend })
      await pair
    }
    client.matchLightGlue({}).catch(() => {})
    expect(argsOf(made.findLast((m) => m.sent.length)).runBackend).toBe('wasm')
    client.terminateAll('reset for this test')
  })
})
