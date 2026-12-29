import { describe, it, expect, vi } from 'vitest'
import { createGpuMatchRun } from './gpuMatchRun.js'
import { rateOfChecks } from '../../core/rateProbe.js'

const INIT = {
  ok: true,
  adapter: 'test gpu',
  budgetBytes: 2 ** 30,
  macPerDispatch: 2 ** 33,
  geometry: { tileA: 64, tileB: 64, workgroup: '16×16', microTile: '4×4', kChunk: 16 },
}
// Matches enough for a conclusive check (gpuMatchRun MIN_VALIDATE_MATCHES), and sets that
// disagree, or are too small to judge by.
const many = (n, off = 0) => Array.from({ length: n }, (_, i) => ({ ia: i, ib: i + off, dist: 1 }))
const AGREE = many(30)
const DISAGREE = many(30, 1)

// `gpu(args, n)` answers the n-th GPU call; `cpu(n)` the n-th WASM call. Both default to
// the same 30 matches, so a check passes.
function fakeClient({ init = INIT, gpu, cpu } = {}) {
  const calls = []
  const cpuCalls = []
  const client = {
    begin: vi.fn(async () => init),
    end: vi.fn(async () => ({
      uploads: 2,
      uploadBytes: 8 * 2 ** 20,
      hits: 3,
      misses: 0,
      evictions: 0,
      peakBytes: 8 * 2 ** 20,
      workingBytes: 2 ** 20,
      gpuMs: 50,
      selectMs: 5,
    })),
    cpuMatch: vi.fn(async (a, b, o, hooks) => {
      cpuCalls.push({ o, hooks })
      if (cpu) return cpu(cpuCalls.length)
      return { matches: AGREE, count: AGREE.length, cpu: true }
    }),
    gpuMatch: vi.fn(async (args) => {
      calls.push(args)
      if (gpu) return gpu(args, calls.length)
      return { matches: AGREE, count: AGREE.length, nA: 10, nB: 10, gpuMs: 1 }
    }),
  }
  return { client, calls, cpuCalls }
}

const D = new Float32Array(16)
const opts = (o = {}) => ({ dim: 16, ratioThreshold: 0.75, crossCheck: true, idA: 'a', idB: 'b', ...o })

describe('createGpuMatchRun', () => {
  it('returns null (and says why) when the GPU is unavailable', async () => {
    const log = vi.fn()
    const { client } = fakeClient({ init: { ok: false, cause: 'no-adapter', reason: 'no WebGPU adapter' } })
    const onRefused = vi.fn()
    expect(await createGpuMatchRun({ client, log, cacheBudgetBytes: 2 ** 30, onRefused })).toBeNull()
    expect(onRefused.mock.calls).toEqual([['no-adapter']])
    expect(log.mock.calls[0][0]).toMatch(/not available \(no WebGPU adapter\)/)
    expect(log.mock.calls[0][1]).toBe('warn')
  })

  it("checks the first full match on WASM beside the GPU, and sends each image's descriptors only once", async () => {
    const log = vi.fn()
    const { client, calls } = fakeClient()
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 2 ** 30, runId: 'r1' })
    await run.match(D, D, opts({ idA: 'a', idB: 'b' }))
    await run.match(D, D, opts({ idA: 'a', idB: 'c' }))
    await run.match(D, D, opts({ idA: 'b', idB: 'c' }))
    expect(calls[0]).toMatchObject({ idA: 'a', idB: 'b', runId: 'r1' })
    expect(calls[0].descA).toBe(D)
    expect(calls[1]).toMatchObject({ idA: 'a', idB: 'c', descA: null })
    expect(calls[1].descB).toBe(D) // c not yet uploaded
    expect(calls[2]).toMatchObject({ descA: null, descB: null })
    // One WASM match, the check's.
    expect(client.cpuMatch).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.some(([m]) => /GPU validate \(full match.*PASS/.test(m))).toBe(true)
    const rec = await run.finish()
    expect(rec).toMatchObject({ backend: 'gpu', fallbacks: 0, gpuMatches: { full: 3, gate: 0 } })
    expect(client.end).toHaveBeenCalledWith({ runId: 'r1' }, { cancelled: false })
  })

  it('matches the later pairs on the GPU while the check runs, and uses them only after it passed', async () => {
    let finishCheck
    const { client, calls } = fakeClient({
      cpu: () =>
        new Promise((resolve) => {
          finishCheck = () => resolve({ matches: AGREE, count: AGREE.length })
        }),
    })
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    const done = []
    const pairs = ['b', 'c', 'd'].map((idB) => run.match(D, D, opts({ idB })).then((r) => done.push(r)))
    for (let k = 0; k < 10; k++) await Promise.resolve()
    expect(calls).toHaveLength(3) // all three on the GPU already
    expect(done).toHaveLength(0) // none answered before the verdict
    finishCheck()
    await Promise.all(pairs)
    expect(done).toHaveLength(3)
    expect(done.every((r) => !r.cpu)).toBe(true)
  })

  // Stored SIFT is bytes, which both processors match bit for bit; float descriptors can
  // differ in a match or two, as these two matchers do.
  const BYTES = new Uint8Array(16)
  const SIFT = many(200)
  const ONE_OFF = SIFT.map((m, i) => (i ? m : { ...m, ib: 999 }))
  it.each([
    ['byte descriptors to the CPU once it is weighed faster', BYTES, 'wasm', 2, ONE_OFF, [['cpu-faster']]],
    ['byte descriptors on a GPU weighed faster', BYTES, 'webgpu', 2, SIFT, []],
    ['float descriptors, which it does not weigh, on the GPU', D, 'wasm', 0, SIFT, []],
  ])('keeps or sends %s', async (_, desc, processor, weighings, last, left) => {
    let finishCheck
    let clock = 0
    const { client, cpuCalls } = fakeClient({
      gpu: () => ({ matches: SIFT, count: 200, gpuMs: 1, at: (clock += 100), waiting: 8 }),
      cpu: (n) => {
        cpuCalls.at(-1).hooks.onTiming?.({ workerMs: 200 })
        const answer = { matches: ONE_OFF, count: 200 }
        return n > 1 ? answer : new Promise((resolve) => (finishCheck = () => resolve(answer)))
      },
    })
    const heard = [] // [checks, answers] at each weighing
    const onWeigh = vi.fn(({ checks, answers }) => {
      heard.push([checks.length, answers.length])
      return answers.length < 2 ? null : processor
    })
    const onLeft = vi.fn()
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30, onWeigh, onLeft, queued: 8 })
    const match = (idB, kind) => run.match(desc, desc, opts({ idB, kind }))
    // `b` is checked on both; the GPU answers `x` while that check runs.
    const early = [match('b'), match('x')]
    for (let k = 0; k < 10; k++) await Promise.resolve()
    finishCheck()
    await Promise.all(early)
    await match('c', 'gate') // no full match: neither a check nor an answer that counts
    await match('d')
    await match('e')
    // Weighed with the check, of the worker's own time, and each answer after it.
    expect(heard).toEqual(
      weighings
        ? [
            [1, 1],
            [1, 2],
          ]
        : [],
    )
    if (weighings) expect(onWeigh.mock.calls[0][0].checks).toEqual([{ units: 16, gpuMs: 1, cpuMs: 200 }])
    expect((await match('f')).matches).toEqual(last)
    expect([run.moved, onLeft.mock.calls]).toEqual([left.length > 0, left])
    // Where the pairs move, the GPU's worker is free for them.
    expect(cpuCalls.at(-1).hooks.moved).toBe(left.length > 0)
    // A pair of float descriptors stays on the GPU also after a move.
    expect((await run.match(D, D, opts({ idB: 'g' }))).onGpu).toBe(true)
    expect((await run.finish()).backend).toBe('gpu')
  })

  // A check of 100 ms on the GPU and 155 ms on a worker, then full answers 120 ms apart, as
  // the run's own weighing takes them: 8 workers at 155 ms are more than 1.7 times a GPU that
  // does a pair in 100 ms or in 120.
  it.each([
    // [case, matches still waiting at each answer, gate calls between, pairs on the GPU]
    ['stays on a GPU that has nothing else to do when it answers', 0, false, 20],
    ['stays on one that the gate keeps waiting for full matches', 0, true, 20],
    ['stays on one with fewer matches waiting than the CPU has workers', 7, false, 20],
    ['leaves a slow GPU whose queue stays full', 31, false, 10],
  ])('%s', async (_, waiting, gates, onGpuPairs) => {
    let clock = 0,
      fulls = 0
    const { client } = fakeClient({
      gpu: (args) => {
        // (the gate's calls are those of the photos `g…`)
        if (args.idB?.startsWith('g')) return { matches: AGREE, count: AGREE.length, gpuMs: 1, at: clock, waiting: 0 }
        const gpuMs = fulls++ ? 3 : 100 // the checked pair is the first of them
        return { matches: AGREE, count: AGREE.length, gpuMs, at: (clock += 120), waiting }
      },
      cpu: () => {
        client.cpuMatch.mock.calls.at(-1)[3]?.onTiming?.({ workerMs: 155 })
        return { matches: AGREE, count: AGREE.length }
      },
    })
    const onWeigh = ({ checks, answers }) => {
      const rates = rateOfChecks({ checks, answers, lanes: 8, minMs: 100, minAnswers: 8, minSpanMs: 500 })
      return rates && (rates.cpu.rate > 1.7 * rates.gpu.rate ? 'wasm' : 'webgpu')
    }
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30, onWeigh, queued: 8 })
    const bytes = new Uint8Array(16)
    let onGpu = 0
    for (let k = 0; k < 20; k++) {
      if (gates) await run.match(bytes, bytes, opts({ idB: `g${k}`, kind: 'gate' }))
      if ((await run.match(bytes, bytes, opts({ idB: `p${k}` }))).onGpu) onGpu++
    }
    expect(onGpu).toBe(onGpuPairs)
  })

  // The device is lost under the calls `lostAt`.
  it.each([
    ['begins again within half the memory, and matches the pairs the loss cost there', [2, 3], 2, 0, [500]],
    ['begins no third run after a second loss soon after', [2, 3, 4, 5], 2, 2, [500, 250]],
  ])('%s', async (_, lostAt, begins, fallbacks, limits) => {
    const onLoss = vi.fn()
    const { client, calls } = fakeClient({
      gpu: (args, n) => {
        // As the app's client does, a pair list is given away with its call.
        if (args.order) structuredClone(args.order.pairs, { transfer: [args.order.pairs.buffer] })
        return lostAt.includes(n) ? { lost: 'device lost' } : { matches: AGREE, count: AGREE.length }
      },
    })
    const run = await createGpuMatchRun({
      client,
      log: vi.fn(),
      cacheBudgetBytes: 2 ** 30,
      limits: { vramBytes: 1000 },
      onLoss,
    })
    run.setPairOrder([[{ uuid: 'a' }, { uuid: 'b' }]])
    await run.match(D, D, opts())
    await Promise.all([run.match(D, D, opts()), run.match(D, D, opts())])
    // Without the requests of a run that waits for the GPU.
    const begun = client.begin.mock.calls.map(([given]) => given).filter((given) => !given.again)
    expect(begun).toHaveLength(begins)
    expect(begun.at(-1).vramBytes).toBe(500)
    expect(onLoss.mock.calls.map(([l]) => l.vramBytes)).toEqual(limits)
    // The new device has nothing cached: the descriptors and the pair list go again.
    expect(calls[3]).toMatchObject({ descA: D, order: { ids: ['a', 'b'] } })
    expect((await run.finish()).fallbacks).toBe(fallbacks)
  })

  // A run whose second lost device within two minutes is its first here: `lose(true)` loses
  // the device; each request for a GPU is answered by the test.
  async function waiting({ unchecked = false, desc = D, ...options } = {}) {
    let lost = false
    const asks = []
    const { client, calls } = fakeClient({
      gpu: () => (lost ? { lost: 'device lost' } : { matches: AGREE, count: AGREE.length }),
    })
    let first = !!options.lostGpu?.resumed
    client.begin = vi.fn((given) => {
      if (!given.again || first) return ((first = false), Promise.resolve(INIT))
      return new Promise((answer) => asks.push({ given, answer }))
    })
    const heard = { onLoss: vi.fn(), onLeft: vi.fn(), onBack: vi.fn() }
    const lostGpu = options.lostGpu ?? {}
    const run = await createGpuMatchRun({
      client,
      log: vi.fn(),
      cacheBudgetBytes: 2 ** 30,
      limits: { vramBytes: 1000, lastLossAt: 1 },
      now: () => 2,
      lostGpu,
      ...heard,
      ...options,
    })
    if (!unchecked) await run.match(desc, desc, opts())
    const lose = (yes) => (lost = yes)
    const onGpu = async () => !!(await run.match(desc, desc, opts())).onGpu
    // Another run inside the same matching run: a pass that detected photos again.
    const inner = () =>
      createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30, lostGpu, now: () => 2, ...heard })
    return { run, client, calls, asks, heard, lostGpu, lose, onGpu, inner }
  }
  // What the run does of an answer is done once the microtasks are.
  const settled = () => new Promise((resolve) => setImmediate(resolve))

  it('after a second loss soon after asks for a GPU after each pair, one request at a time, and goes back within half again', async () => {
    const { calls, client, asks, heard, lostGpu, lose, onGpu, run } = await waiting()
    lose(true)
    expect(await onGpu()).toBe(false)
    expect([heard.onLeft.mock.calls, heard.onLoss.mock.calls[0][0].vramBytes, lostGpu.away]).toEqual([
      [['device-lost', true]],
      500,
      true,
    ])
    // Three pairs end while the first request is under way.
    await Promise.all([onGpu(), onGpu(), onGpu()])
    expect(asks).toHaveLength(1)
    asks[0].answer({ ok: false, cause: 'no-adapter' })
    await settled()
    expect(await onGpu()).toBe(false)
    expect([asks.length, asks[1].given.vramBytes, heard.onBack.mock.calls.length]).toEqual([2, 500, 0])
    lose(false)
    asks[1].answer(INIT)
    await settled()
    // Said by the first call that goes to the GPU: none may be left to go there.
    expect(heard.onBack).not.toHaveBeenCalled()
    expect(await onGpu()).toBe(true)
    expect(heard.onBack.mock.calls).toEqual([[INIT]])
    // The new device has nothing cached.
    expect(calls.at(-1)).toMatchObject({ descA: D, descB: D })
    // One more loss, however late: the CPU to the end, and nothing is asked.
    lose(true)
    expect([await onGpu(), await onGpu()]).toEqual([false, false])
    expect(heard.onLeft.mock.calls).toEqual([['device-lost', true], ['device-lost']])
    expect([asks.length, client.begin.mock.calls.length, lostGpu.away]).toEqual([2, 3, false])
    expect((await run.finish()).backend).toBe('gpu→wasm')
  })

  it('weighs nothing on a GPU that a wait got back, nor on the new one after a first loss', async () => {
    const desc = new Uint8Array(16)
    const onWeigh = vi.fn(() => 'wasm')
    const { asks, lose, onGpu } = await waiting({ unchecked: true, desc, onWeigh })
    lose(true)
    await onGpu()
    lose(false)
    asks[0].answer(INIT)
    await settled()
    expect([await onGpu(), await onGpu(), await onGpu()]).toEqual([true, true, true])

    const { client } = fakeClient({
      gpu: (_, n) => (n === 1 ? { lost: 'device lost' } : { matches: AGREE, count: AGREE.length }),
    })
    const limits = { vramBytes: 1000 }
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30, limits, onWeigh })
    for (const idB of ['b', 'c', 'd']) expect((await run.match(desc, desc, opts({ idB }))).onGpu).toBe(true)
    expect(client.begin).toHaveBeenCalledTimes(2)
    expect(onWeigh).not.toHaveBeenCalled()
  })

  it('stops asking once the GPU that the browser gives cannot hold the run', async () => {
    const { asks, lose, onGpu } = await waiting()
    lose(true)
    await onGpu()
    asks[0].answer({ ok: false, cause: 'too-small', reason: 'a pair needs more' })
    await settled()
    await onGpu()
    expect(asks).toHaveLength(1)
  })

  it('ends without the request under way, and ends the run that a later answer began', async () => {
    const { asks, client, lose, onGpu, run, heard } = await waiting()
    lose(true)
    await onGpu()
    await run.finish()
    expect(client.end).toHaveBeenCalledTimes(1)
    asks[0].answer(INIT)
    await settled()
    expect(client.end).toHaveBeenCalledTimes(2)
    expect(heard.onBack).not.toHaveBeenCalled()
  })

  // The worker ends a request at its limit (gpu/device.js): two would each begin a run there.
  it('makes no second request while one is under way, however long that takes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { asks, lose, onGpu } = await waiting()
      lose(true)
      await onGpu()
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      await onGpu()
      expect(asks).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the runs inside it off the GPU too, after a loss of the one it came back to', async () => {
    const { asks, client, lose, onGpu, inner } = await waiting()
    lose(true)
    await onGpu()
    asks[0].answer(INIT)
    await settled()
    await onGpu()
    const begun = client.begin.mock.calls.length
    expect(await inner()).toBeNull()
    expect(client.begin).toHaveBeenCalledTimes(begun)
  })

  it('shows a return that a run inside it starts with, also in one that is continued', async () => {
    const stopped = { away: true, resumed: true }
    const { lose, onGpu, inner, heard, client } = await waiting({ lostGpu: stopped })
    // Continued with a GPU at once: no return of this run. It waits again at the next loss.
    expect(heard.onBack).not.toHaveBeenCalled()
    lose(true)
    await onGpu()
    expect(stopped.away).toBe(true)
    client.begin.mockImplementationOnce(async () => INIT)
    const run = await inner()
    lose(false)
    await run.match(D, D, opts())
    expect([heard.onBack.mock.calls.length, stopped.returned]).toEqual([1, true])
  })

  it('asks no more once a check of its results, under way at the loss, fails', async () => {
    let check
    const held = new Promise((answer) => (check = answer))
    const { asks, lose, run, heard, lostGpu, client } = await waiting({ unchecked: true })
    client.cpuMatch.mockImplementationOnce(() => held)
    const checked = run.match(D, D, opts())
    await settled()
    lose(true)
    await run.match(D, D, opts())
    expect(asks).toHaveLength(1)
    check({ matches: DISAGREE, count: DISAGREE.length })
    await checked
    asks[0].answer(INIT)
    await settled()
    await run.match(D, D, opts())
    expect([asks.length, heard.onBack.mock.calls.length, lostGpu.ended]).toEqual([1, 0, true])
  })

  it.each([
    ['was refused: the run waits, with the limit halved once', false, [['device-lost', true]], 1, true],
    ['was cut off by a Cancel: nothing is to wait for', true, [], 0, false],
  ])('halves no further where the new device after a first loss %s', async (_, cancels, left, asked, away) => {
    let cancelled = false
    const { asks, client, lose, onGpu, heard, lostGpu } = await waiting({
      limits: { vramBytes: 1000 },
      shouldCancel: () => cancelled,
    })
    client.begin.mockImplementationOnce(async () => {
      cancelled = cancels
      return { ok: false, cause: cancels ? undefined : 'no-adapter', reason: 'none' }
    })
    lose(true)
    await onGpu().catch(() => {}) // a cancelled run rejects
    expect(heard.onLoss.mock.calls.map(([loss]) => loss.vramBytes)).toEqual([500])
    expect([heard.onLeft.mock.calls, asks.length, lostGpu.away]).toEqual([left, asked, away])
  })

  it('sends a pair list with the one next GPU call', async () => {
    const { client, calls } = fakeClient()
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    const [a, b, c] = ['a', 'b', 'c'].map((uuid) => ({ uuid }))
    run.setPairOrder([
      [a, b],
      [c, a],
    ])
    await run.match(D, D, opts())
    await run.match(D, D, opts())
    // Each uuid once, and the pairs as indices into them.
    const order = { ids: ['a', 'b', 'c'], pairs: Uint32Array.of(0, 1, 2, 0) }
    expect(calls.map((x) => x.order)).toEqual([order, undefined])
  })

  it('resends with buffers when the worker reports a cache miss', async () => {
    const { client, calls } = fakeClient({
      gpu: (args, n) => (n === 3 ? { needs: ['a'] } : { matches: AGREE, count: AGREE.length }),
    })
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    await run.match(D, D, opts())
    await run.match(D, D, opts())
    expect(calls[1]).toMatchObject({ descA: null, descB: null })
    await run.match(D, D, opts()) // miss → resend
    expect(calls[3].descA).toBe(D)
    expect(calls[3].descB).toBe(D)
    expect(client.cpuMatch).toHaveBeenCalledTimes(1) // the check alone
  })

  it('answers every pair that waited, and the rest of the run, on WASM when the check fails', async () => {
    const log = vi.fn()
    const { client } = fakeClient({ gpu: () => ({ matches: DISAGREE, count: DISAGREE.length }) })
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 2 ** 30 })
    const [r1, r2] = await Promise.all([run.match(D, D, opts()), run.match(D, D, opts({ idB: 'c' }))])
    expect(r1).toMatchObject({ backend: 'wasm', matches: AGREE })
    expect(r2.cpu).toBe(true) // its GPU answer was thrown away
    const r3 = await run.match(D, D, opts({ idB: 'd' }))
    expect(r3.cpu).toBe(true)
    expect(client.gpuMatch).toHaveBeenCalledTimes(2) // the third never touched the GPU
    expect(log.mock.calls.some(([m, l]) => /FAIL/.test(m) && l === 'error')).toBe(true)
    const rec = await run.finish()
    expect(rec.backend).toBe('gpu→wasm')
    expect(rec.disabledReason).toMatch(/disagreement/)
    expect(rec.gpuMatches.full).toBe(0)
  })

  it('an inconclusive check (a pair with almost no matches) validates on the next pair instead', async () => {
    const log = vi.fn()
    const { client } = fakeClient({
      gpu: (args, n) => (n === 1 ? { matches: [], count: 0 } : { matches: AGREE, count: AGREE.length }),
      cpu: (n) => (n === 1 ? { matches: many(1), count: 1 } : { matches: AGREE, count: AGREE.length }),
    })
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 2 ** 30 })
    const [r1, r2, r3] = await Promise.all([
      run.match(D, D, opts()),
      run.match(D, D, opts({ idB: 'c' })),
      run.match(D, D, opts({ idB: 'd' })),
    ])
    expect(client.cpuMatch).toHaveBeenCalledTimes(2) // the first check and the second
    expect(log.mock.calls.some(([m]) => /inconclusive/.test(m))).toBe(true)
    expect(r1.backend).toBe('wasm') // too few to judge: the WASM answer
    expect(r2.cpu || r3.cpu).toBeFalsy()
    const rec = await run.finish()
    expect(rec.backend).toBe('gpu')
    expect(rec.disabledReason ?? null).toBeNull()
  })

  it('says once that the GPU left work out, and takes the answer it gave when asked again', async () => {
    const log = vi.fn()
    const { client } = fakeClient({ gpu: () => ({ matches: AGREE, count: AGREE.length, unproven: true }) })
    const onLeftOut = vi.fn()
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 1, onLeftOut })
    for (let k = 0; k < 3; k++) expect((await run.match(D, D, opts())).onGpu).toBe(true)
    const rec = await run.finish()
    expect(rec).toMatchObject({ backend: 'gpu', fallbacks: 0 })
    expect(log.mock.calls.filter(([m, level]) => /left out work/.test(m) && level === 'warn')).toHaveLength(1)
    expect(log.mock.calls.at(-1)[0]).toMatch(/3 pairs matched again/)
    expect(onLeftOut).toHaveBeenCalledTimes(1)
  })

  it('hears also of a pair whose work the GPU left out twice', async () => {
    const log = vi.fn()
    const leftOutTwice = Object.assign(new Error('left out'), { code: 'gpu-left-out' })
    const { client } = fakeClient({
      gpu: (_, n) => {
        if (n > 1) throw leftOutTwice
        return { matches: AGREE, count: AGREE.length }
      },
    })
    const onLeftOut = vi.fn()
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 1, onLeftOut })
    for (let k = 0; k < 3; k++) await run.match(D, D, opts())
    expect(await run.finish()).toMatchObject({ fallbacks: 2 })
    expect(onLeftOut).toHaveBeenCalledTimes(1)
    expect(log.mock.calls.filter(([m]) => /left out work/.test(m))).toHaveLength(1)
  })

  it('begins with care on a GPU that was lost, before this run or in it', async () => {
    const care = async (options, lose = false) => {
      const { client } = fakeClient({
        gpu: (_, n) => (lose && n === 1 ? { lost: 'gone' } : { matches: AGREE, count: AGREE.length }),
      })
      const run = await createGpuMatchRun({ client, log: () => {}, cacheBudgetBytes: 1, ...options })
      await run.match(D, D, opts())
      return client.begin.mock.calls.map(([o]) => !!o.careful)
    }
    expect(await care({})).toEqual([false])
    expect(await care({ careful: true })).toEqual([true])
    expect(await care({ lostGpu: { vramLimit: 2 ** 30 } })).toEqual([true])
    expect(await care({}, true)).toEqual([false, true])
  })

  it('falls back per pair on a GPU error and logs only the first', async () => {
    const log = vi.fn()
    const { client } = fakeClient({
      gpu: (args, n) => {
        if (n > 1) throw new Error('device lost')
        return { matches: AGREE, count: AGREE.length }
      },
    })
    const run = await createGpuMatchRun({ client, log, cacheBudgetBytes: 2 ** 30 })
    await run.match(D, D, opts())
    const r2 = await run.match(D, D, opts())
    const r3 = await run.match(D, D, opts())
    expect(r2.cpu && r3.cpu).toBe(true)
    expect(log.mock.calls.filter(([m]) => /GPU matching failed on a pair: device lost/.test(m))).toHaveLength(1)
    const rec = await run.finish()
    expect(rec).toMatchObject({ backend: 'gpu→wasm', fallbacks: 2, disabledReason: null, firstError: 'device lost' })
  })

  it.each([
    // [cause, the GPU call after the first, or the first; the calls that end it; whether the first is on the GPU]
    ['gpu-errors', (n) => (n > 1 ? 'throws' : AGREE), 4, true],
    ['device-lost', (n) => (n > 1 ? 'lost' : AGREE), 4, true],
    ['gpu-failed', () => 'throws', 1, false],
    ['gpu-check', () => DISAGREE, 1, false],
  ])('says once why it leaves the GPU: %s', async (cause, answer, pairs, firstOnGpu) => {
    const { client } = fakeClient({
      gpu: (_, n) => {
        const matches = answer(n)
        if (matches === 'throws') throw new Error('no buffer')
        return matches === 'lost' ? { lost: 'device lost' } : { matches, count: matches.length }
      },
    })
    const onLeft = vi.fn()
    const log = vi.fn()
    const limits = { vramBytes: 1000, lastLossAt: 1 }
    // A run that is back on a GPU it waited for: a lost device now keeps it off to its end.
    const lostGpu = { returned: true }
    const given = { client, log, cacheBudgetBytes: 2 ** 30, onLeft, limits, lostGpu }
    const run = await createGpuMatchRun({ ...given, now: () => 2 })
    const made = []
    for (let k = 0; k < pairs + 3; k++) made.push(!!(await run.match(D, D, opts())).onGpu)
    expect(onLeft.mock.calls).toEqual([[cause]])
    expect(made).toEqual([firstOnGpu, ...Array(pairs + 2).fill(false)])
    // A problem report lists each failure that the log tells.
    const failures = log.mock.calls.filter(([, level]) => level === 'warn')
    expect(failures.length).toBeGreaterThan(0)
    for (const [, , given] of failures.filter(([m]) => !/summary/.test(m))) expect(given).toEqual({ fallback: true })
  })

  it('after three GPU errors in a row the rest of the run stops trying the GPU', async () => {
    const { client, calls } = fakeClient({
      gpu: (args, n) => {
        if (n > 1) throw new Error('device lost')
        return { matches: AGREE, count: AGREE.length }
      },
    })
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    for (let k = 0; k < 10; k++) await run.match(D, D, opts())
    // The validator, then three failures; the six pairs after go straight to WASM.
    expect(calls).toHaveLength(4)
    expect(client.cpuMatch).toHaveBeenCalledTimes(1 + 9) // the check, then nine pairs
    expect((await run.finish()).disabledReason).toMatch(/3 GPU errors in a row/)
  })

  it('a GPU error on the validating pair disables the GPU for that run, its check answering it', async () => {
    const { client } = fakeClient({
      gpu: () => {
        throw new Error('shader')
      },
    })
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    const [r1, r2] = await Promise.all([run.match(D, D, opts()), run.match(D, D, opts())])
    expect(r1.cpu && r2.cpu).toBe(true)
    // The check's WASM match answers the validator; the waiter needs one of its own.
    expect(client.cpuMatch).toHaveBeenCalledTimes(2)
    expect((await run.finish()).disabledReason).toMatch(/first full match/)
  })

  it('validates subset-gate matches separately and never caches their samples', async () => {
    const { client, calls } = fakeClient()
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30 })
    await run.match(D, D, opts({ kind: 'gate', idA: null, idB: null }))
    await run.match(D, D, opts({ kind: 'gate', idA: null, idB: null }))
    await run.match(D, D, opts())
    expect(client.cpuMatch).toHaveBeenCalledTimes(2) // one check per kind
    expect(calls[1].descA).toBe(D)
    expect(calls[1].descB).toBe(D)
    expect((await run.finish()).gpuMatches).toEqual({ full: 1, gate: 2 })
  })

  it('does not fall back to WASM when the GPU call fails because the run was cancelled', async () => {
    let cancelled = false
    let finishFirst
    const { client } = fakeClient({
      gpu: async (args, n) => {
        if (n === 1) return { matches: AGREE, count: AGREE.length }
        await new Promise((resolve) => {
          finishFirst = resolve
        })
        throw new Error('matching cancelled') // terminateAll rejects in-flight calls
      },
    })
    const run = await createGpuMatchRun({
      client,
      log: vi.fn(),
      cacheBudgetBytes: 2 ** 30,
      shouldCancel: () => cancelled,
    })
    await run.match(D, D, opts())
    const inFlight = run.match(D, D, opts({ idA: 'c', idB: 'd' }))
    await Promise.resolve()
    cancelled = true
    finishFirst()
    await expect(inFlight).rejects.toThrow(/cancel/)
    await expect(run.match(D, D, opts({ idA: 'e', idB: 'f' }))).rejects.toThrow(/cancel/)
    expect(client.cpuMatch).toHaveBeenCalledTimes(1) // the check alone, no fallback
    const rec = await run.finish({ cancelled: true })
    expect(rec.fallbacks).toBe(0)
    // The run is ended after a Cancel too: an idle GPU worker lives on with its buffers.
    expect(client.end).toHaveBeenCalledWith(expect.anything(), { cancelled: true })
  })

  it('pairs waiting for the verdict reject once the run is cancelled, without a WASM fallback', async () => {
    let cancelled = false
    let finishCheck
    const { client } = fakeClient({
      cpu: () =>
        new Promise((resolve) => {
          finishCheck = () => resolve({ matches: AGREE, count: AGREE.length })
        }),
    })
    const run = await createGpuMatchRun({
      client,
      log: vi.fn(),
      cacheBudgetBytes: 2 ** 30,
      shouldCancel: () => cancelled,
    })
    const first = run.match(D, D, opts())
    const waiting = run.match(D, D, opts({ idA: 'c', idB: 'd' }))
    for (let k = 0; k < 10; k++) await Promise.resolve()
    cancelled = true
    finishCheck()
    await expect(first).rejects.toThrow(/cancel/)
    await expect(waiting).rejects.toThrow(/cancel/)
    expect(client.cpuMatch).toHaveBeenCalledTimes(1)
  })

  it('ends the run on the worker after a Cancel too, and takes its refusal as no cache', async () => {
    const { client } = fakeClient()
    client.end.mockRejectedValue(new Error('matching cancelled'))
    const run = await createGpuMatchRun({ client, log: vi.fn(), cacheBudgetBytes: 2 ** 30, runId: 'r2' })
    const rec = await run.finish({ cancelled: true })
    expect(client.end).toHaveBeenCalledWith({ runId: 'r2' }, { cancelled: true })
    expect(rec.cache).toBeNull()
  })
})
