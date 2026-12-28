// A matching run over the real stores and an in-memory storage, saved and reopened. The
// matcher is a fake that answers by the pair: each pair has its own number of matches.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import * as opfs from '../../utils/opfs.js'
import * as workers from '../../workers/computeClient.js'
import { keypointsFromObjects } from '../../core/features/keypoints.js'
import { memoryDirectory, storageNavigator } from '../testOpfs.js'
import { MATCH_INDEX_KEYS, packMatchMarks } from '../../core/features/matchStorage.js'
import { useLog } from '../../composables/useLog.js'
import { shownToasts as toasts } from '../../composables/toasts.testutil.js'
import { useMatchesStore } from '../useMatchesStore.js'
import { useProjectsStore } from '../useProjectsStore.js'
import { useImagesStore } from '../useImagesStore.js'
import { noteGpuLoss } from '../gpuStep.js'
import { ledger } from '../memory.js'
import { _resetFlagsForTests, setTuningOverride } from '../tuningOverrides.js'
import { flushPersistence, retryPersistence } from '../../utils/persistence.js'

// Pairs are matched side by side on every computer, also on one with a single core.
vi.mock('../../workers/computeClient.js', async (importOriginal) => ({ ...(await importOriginal()), POOL_SIZE: 8 }))

const PROJECT = 'p1'
const KEYPOINTS = 1300 // more than the subset gate samples, also when it tests a pair again
const DIM = 128
const GATE_PASSES = 8 // the matches in the gate's samples that let a pair go on
const F = [
  [0, -0.3, 0.2],
  [0.4, 0, -1.1],
  [-0.25, 0.9, 0.05],
]
const uuidsOf = (n) => [...'abcdefgh'.slice(0, n)]

// The pairs end one after another, in the order their matching started: a pair is answered
// once the one before it has ended and its checkpoint is saved. The passes after the pairs
// save none, so there every pair is answered at once.
function inTurns() {
  const waiting = new Map() // pair → { promise, go }
  let inPairs = true
  const next = () => waiting.values().next().value?.go()
  return {
    turn(pair) {
      if (!inPairs) return
      if (!waiting.has(pair)) {
        let go
        waiting.set(pair, { promise: new Promise((resolve) => (go = resolve)), go })
        if (waiting.size === 1) next()
      }
      return waiting.get(pair).promise
    },
    over: () => !inPairs,
    free(now = true) {
      inPairs = !now
    },
    saved({ phase }) {
      inPairs = phase === 'pairs'
      waiting.delete(waiting.keys().next().value)
      next()
    },
  }
}

// `found(pair, how)`: what the matcher finds in a pair of photos (by their letters), in the
// gate's first `sample`, its `larger` one, in `full`, or in full by bridge `repair`.
// `stopAfter`: the full matches after the pair loop that are answered before a Cancel.
let found, stopAfter, stopped, turns, onProgress
beforeEach(() => {
  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  found = () => 150
  stopAfter = Infinity
  stopped = false
  onProgress = () => {}
  turns = inTurns()
  const saveJournal = opfs.saveRunJournal
  vi.spyOn(opfs, 'saveRunJournal').mockImplementation(async (project, journal) => {
    await saveJournal(project, journal)
    turns.saved(journal)
  })
  vi.spyOn(workers, 'matchDescriptors').mockImplementation(async (dA, dB, { ratioThreshold }) => {
    const pair = uuidsOf(8)[dA[0]] + uuidsOf(8)[dB[0]]
    const inFull = dA.length === KEYPOINTS * DIM
    if (inFull && turns.over() && --stopAfter < 0) stopped = true
    if (stopped) throw new Error('matching cancelled')
    const part = dA.length > 600 * DIM ? 'larger' : 'sample'
    const n = found(pair, inFull ? (ratioThreshold > RATIO ? 'repair' : 'full') : part)
    const turn = turns.turn(pair)
    if (inFull || n < GATE_PASSES) await turn // this answer ends the pair
    return { matches: Array.from({ length: n }, (_, i) => ({ ia: i, ib: i, dist: 1 })), count: n }
  })
  vi.spyOn(workers, 'verifyPointPairs').mockImplementation(async (ptsA) => {
    const n = ptsA.length / 2
    return { F, inlierCount: n, hInlierCount: 0, inlierMask: new Float32Array(n).fill(1) }
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function open() {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = PROJECT
  const store = useMatchesStore()
  await store.restore({ projectId: PROJECT })
  return store
}

// The records of `n` photos, their features saved.
async function photos(n) {
  const kps = keypointsFromObjects(
    Array.from({ length: KEYPOINTS }, (_, i) => ({ x: (i % 35) * 50, y: Math.floor(i / 35) * 50, nx: 0, ny: 0 })),
  )
  for (const [i, uuid] of uuidsOf(n).entries()) {
    await opfs.saveKeypoints(PROJECT, uuid, kps)
    await opfs.saveDescriptors(PROJECT, uuid, new Uint8Array(KEYPOINTS * DIM).fill(i))
  }
  const record = { kpStatus: 'done', kpCount: KEYPOINTS, descDim: DIM, descNorm: 'root' }
  return uuidsOf(n).map((uuid) => ({ id: `id-${uuid}`, uuid, name: `${uuid}.jpg`, ...record }))
}

const RATIO = 0.7
const run = (store, imgs, { resume = null, ...settings } = {}) =>
  store.matchAll(
    imgs,
    {
      strategy: 'exhaustive',
      ratioThreshold: RATIO,
      repairSplits: false,
      _journalMs: 0,
      subsetGateMinPairs: 0,
      ...settings,
    },
    (...told) => onProgress(...told),
    () => stopped,
    { resume },
  )

// What a project keeps of each pair.
const contents = async (store) => {
  const out = {}
  for (const [pid, e] of store.matchStore) {
    const { status, rawCount, inlierCount, enabled, weak, gated = false } = e
    const matches = (await store.readPairMatches(pid)).length / 2
    out[pid] = { status, rawCount, inlierCount, enabled, weak, gated, hasF: !!e.F, matches }
  }
  return out
}

it.each([
  // [what ends the last pair, its matches in the gate's samples and in full]
  ['the subset gate', 0, 0],
  ['too few raw matches', 150, 5],
])('a reopened project holds every pair when %s ends the last one after a checkpoint', async (_name, gate, full) => {
  const imgs = await photos(3)
  found = (pair, how) => (pair === 'bc' ? (how === 'full' ? full : gate) : 150)
  const store = await open()
  await run(store, imgs, { subsetGateRescueDegree: 0, subsetGateNearMiss: 0 })
  const matched = await contents(store)
  expect(Object.keys(matched)).toHaveLength(3)
  expect(matched['b--c'].inlierCount).toBe(0)
  expect(await contents(await open())).toEqual(matched)
})

it('a gated run killed after its pairs rescues the same pairs when it is continued', async () => {
  const imgs = await photos(4)
  // The gate stops each pair of photo d, whose full match is good.
  found = (pair, how) => (how === 'sample' && pair.includes('d') ? 1 : 150)
  const whole = await open()
  await run(whole, imgs)
  const expected = await contents(whole)
  expect(expected['a--d']).toMatchObject({ gated: false, inlierCount: 150 })

  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  await photos(4)
  const killed = await open()
  const save = opfs.saveRunJournal.getMockImplementation()
  await new Promise((afterPairs) => {
    opfs.saveRunJournal.mockImplementation(async (project, journal) => {
      await save(project, journal)
      // The tab dies here: this write never comes back to the run.
      if (journal.phase === 'post') await new Promise(() => afterPairs())
    })
    run(killed, imgs)
  })
  opfs.saveRunJournal.mockImplementation(save)
  const store = await open()
  expect((await contents(store))['a--d']).toMatchObject({ gated: true, inlierCount: 0 })
  await run(store, imgs, { resume: await opfs.loadRunJournal(PROJECT, 'match') })
  expect(await contents(store)).toEqual(expected)
})

const totals = ({ matchRun: r }) =>
  Object.fromEntries(
    ['nPairs', 'accepted', 'weak', 'rejected', 'skipped', 'gated', 'inliers', 'meanInlierRatio', 'degenerate'].map(
      (k) => [k, r[k]],
    ),
  )
const good = (pairs) => Object.values(pairs).filter((e) => e.inlierCount === 150).length

it.each([
  // [where it stops, photos, settings, what is found, repairs answered, good pairs: then, in the end]
  [
    'the gate rescue: the photo then has enough pairs, but not all of them',
    5,
    { subsetGateRescueDegree: 2 },
    (pair, how) => (how === 'sample' && pair.includes('e') ? 1 : 150),
    ...[2, 8, 10],
  ],
  [
    'bridge repair: the pieces are joined then, but not by each pair it chose',
    5,
    { subsetGate: false, repairSplits: true },
    // a–b stand apart from c–e until the repair matches them with looser gates.
    (pair, how) => (how === 'repair' || /ab|[cde]{2}/.test(pair) ? 150 : 10),
    ...[1, 5, 10],
  ],
  [
    'the second round of bridge repair',
    7,
    { subsetGate: false, repairSplits: true, bridgePerComponent: 1 },
    // Of the pieces a–c, d–e and f–g the first round joins d–e, and fails with a–f.
    (pair, how) => (/[abc]{2}|de|fg/.test(pair) || (how === 'repair' && pair !== 'af') ? 150 : 10),
    ...[2, 6, 7],
  ],
])('a run stopped inside %s, gives what an unbroken one gives when it is continued', async (_n, ...row) => {
  const [n, settings, finds, k, then, end] = row
  // Over pairs that an earlier run had matched, or not: the same.
  const matchedBefore = async (imgs) => {
    found = () => 120
    await run(await open(), imgs, { subsetGate: false })
    turns.free(false)
  }
  const imgs = await photos(n)
  found = finds
  const whole = await open()
  await run(whole, imgs, settings)
  const expected = await contents(whole)
  expect(good(expected)).toBe(end)

  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  await photos(n)
  stopAfter = k
  await run(await open(), imgs, settings)
  stopAfter = Infinity
  stopped = false
  const store = await open()
  expect(good(await contents(store))).toBe(then)
  await run(store, imgs, { ...settings, resume: await opfs.loadRunJournal(PROJECT, 'match') })
  expect(await contents(store)).toEqual(expected)
  expect([...store.matchStore.keys()]).toEqual([...whole.matchStore.keys()])
  expect(totals(store)).toEqual(totals(whole))

  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  await matchedBefore(await photos(n))
  found = finds
  stopAfter = k
  await run(await open(), imgs, settings)
  stopAfter = Infinity
  stopped = false
  const over = await open()
  expect(good(await contents(over))).toBe(then)
  await run(over, imgs, { ...settings, resume: await opfs.loadRunJournal(PROJECT, 'match') })
  expect(await contents(over)).toEqual(expected)
  expect(totals(over)).toEqual(totals(whole))
})

it.each([
  // [what fails, settings, what is found the second time, the pairs then, the counts of the run]
  [
    // The gate stops the other pairs of d. That a–d was matched once gives d no pair now.
    'in the pair loop, its photo is short of pairs for the gate rescue',
    { subsetGateRescueDegree: 1, subsetGateNearMiss: 0 },
    (pair, how) => {
      if (pair === 'ad') throw new Error('worker lost')
      return how === 'sample' && pair.includes('d') ? 1 : 150
    },
    { 'a--d': 120, 'b--d': 150, 'c--d': 150 },
    { accepted: 5, gated: 0 },
  ],
  [
    'in the gate rescue, the gate stopped it',
    { subsetGateRescueDegree: 1, subsetGateNearMiss: 0 },
    (pair, how) => {
      if (pair === 'ad' && how === 'larger') throw new Error('worker lost')
      return how === 'sample' && pair.includes('d') ? 1 : 150
    },
    { 'a--d': 0, 'b--d': 150, 'c--d': 150 },
    { accepted: 5, gated: 1 },
  ],
])('a pair that was matched before and fails %s', async (_name, settings, again, then, counts) => {
  const imgs = await photos(4)
  found = () => 120
  await run(await open(), imgs, { subsetGate: false })
  found = again
  turns.free()
  const store = await open()
  await run(store, imgs, settings)
  const inliers = Object.fromEntries([...store.matchStore].map(([pid, e]) => [pid, e.inlierCount]))
  expect(inliers).toEqual({ 'a--b': 150, 'a--c': 150, 'b--c': 150, ...then })
  expect(totals(store)).toMatchObject({ nPairs: 6, inliers: 5 * 150, ...counts })
  expect(await contents(await open())).toEqual(await contents(store))
  expect(await opfs.loadRunJournal(PROJECT, 'match')).toBeNull()
})

it('a pair that failed and does worse in bridge repair keeps its earlier matches, and counts for nothing', async () => {
  const imgs = await photos(5)
  // a–b hang on c–e by the weak pair a–c alone, as an earlier run left it.
  const apart = (pair) => !/ab|[cde]{2}/.test(pair)
  const settings = { subsetGate: false, minMatches: 30 }
  found = (pair) => (pair === 'ac' ? 20 : apart(pair) ? 5 : 150)
  const first = await open()
  await run(first, imgs, settings)
  expect(first.getMatch('a', 'c')).toMatchObject({ weak: true, inlierCount: 20 })
  found = (pair, how) => {
    if (pair === 'ac' && how === 'full') throw new Error('worker lost')
    return apart(pair) ? 5 : 150
  }
  turns.free()
  const store = await open()
  await run(store, imgs, { ...settings, repairSplits: true })
  expect(store.getMatch('a', 'c')).toMatchObject({ weak: true, inlierCount: 20 })
  expect(await store.readPairMatches('a--c')).toHaveLength(40)
  expect(totals(store)).toMatchObject({ nPairs: 10, accepted: 4, weak: 0, inliers: 4 * 150 })
  // It was matched again, with a worse result: no pair failed.
  const closing = useLog().entries.value.findLast((e) => e.level === 'success')
  expect(closing.message).toMatch(/1 not better than before/)
  expect(closing.message).not.toMatch(/failed/)
})

it('a pair removed while bridge repair matches it again does not come back', async () => {
  const imgs = await photos(5)
  const apart = (pair) => !/ab|[cde]{2}/.test(pair)
  let removed = 0
  const store = await open()
  found = (pair, how) => {
    if (how === 'repair' && pair === 'ac') {
      removed++
      store.removeMatchesForImage('a')
    }
    return pair === 'ac' && how !== 'repair' ? 20 : apart(pair) ? 5 : 150
  }
  await run(store, imgs, { subsetGate: false, minMatches: 30, repairSplits: true })
  expect(removed).toBe(1)
  expect([...store.matchStore.keys()].filter((pid) => pid.includes('a'))).toEqual([])
  // (of the six pairs matched again the three of `b` count)
  expect(totals(store)).toMatchObject({ accepted: 4, weak: 0, skipped: 3 })
  expect(await contents(await open())).toEqual(await contents(store))
})

it('a pair matched again on the GPU keeps its earlier matches until the new ones are there', async () => {
  const imgs = await photos(4)
  found = () => 120
  await run(await open(), imgs, { subsetGate: false })
  turns.free()
  const store = await open()
  const geometry = { tileA: 64, tileB: 64, workgroup: '16×16', microTile: '4×4', kChunk: 4 }
  const gpu = { ok: true, geometry, adapter: 'test', macPerDispatch: 1e9, budgetBytes: 2 ** 30, byteDot: 'test' }
  vi.spyOn(workers, 'matchGpuBegin').mockResolvedValue(gpu)
  vi.spyOn(workers, 'matchGpuEnd').mockResolvedValue({})
  const during = []
  const answer = (n) => ({ matches: Array.from({ length: n }, (_, i) => ({ ia: i, ib: i, dist: 1 })), count: n })
  vi.spyOn(workers, 'matchDescriptorsGpu').mockImplementation(async ({ idA, idB }) => {
    const e = store.getMatch(idA, idB)
    during.push([store.matching, e.status, e.inlierCount])
    if (idA === 'a' && idB === 'd') throw new Error('device lost')
    return answer(150)
  })
  // The check of the first pair, and the pair that the GPU fails with: on the processor.
  found = (pair) => {
    if (pair === 'ad') throw new Error('worker lost')
    return 150
  }
  await run(store, imgs, { subsetGate: false, useGpu: true })
  expect(during).toEqual(Array(6).fill([true, 'done', 120]))
  expect(store.matching).toBe(false)
  const inliers = Object.fromEntries([...store.matchStore].map(([pid, e]) => [pid, e.inlierCount]))
  expect(inliers).toEqual({ 'a--b': 150, 'a--c': 150, 'a--d': 120, 'b--c': 150, 'b--d': 150, 'c--d': 150 })
  expect(store.matchRun.backend.backend).toMatch(/gpu/)
  expect(await contents(await open())).toEqual(await contents(store))
})

it('a tab that dies inside the gate rescue, after a save, leaves out no pair either', async () => {
  const imgs = await photos(5)
  const settings = { subsetGateRescueDegree: 2 }
  found = (pair, how) => (how === 'sample' && pair.includes('e') ? 1 : 150)
  const whole = await open()
  await run(whole, imgs, settings)
  const expected = await contents(whole)

  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  await photos(5)
  const store = await open()
  const verify = workers.verifyPointPairs.getMockImplementation()
  let calls = 0
  await new Promise((dead) => {
    // Two pairs of e are recovered, and a save for another reason writes them; the others
    // never end, as the tab dies then.
    onProgress = (k, _n, _label, _f, phase) => {
      if (phase === 'rescue' && k === 2) store.importMatches([{ uuidA: 'x', uuidB: 'y', matches: [[1, 1]] }]).then(dead)
    }
    workers.verifyPointPairs.mockImplementation((...args) =>
      turns.over() && ++calls > 2 ? new Promise(() => {}) : verify(...args),
    )
    run(store, imgs, settings)
  })
  onProgress = () => {}
  workers.verifyPointPairs.mockImplementation(verify)
  const again = await open()
  expect(good(await contents(again))).toBe(8)
  await run(again, imgs, { ...settings, resume: await opfs.loadRunJournal(PROJECT, 'match') })
  const { 'x--y': _added, ...pairs } = await contents(again)
  expect(pairs).toEqual(expected)
})

it.each([
  ['ends', false],
  ['is cancelled', true],
])('a run whose matches could not be saved and that %s matches every pair when it is continued', async (_n, cancel) => {
  const imgs = await photos(4)
  await run(await open(), imgs, { subsetGate: false })
  // Matched again with other settings, and only the small journal finds room on the disk.
  const settings = { subsetGate: false, minMatches: 20 }
  const save = opfs.saveMatchDocument
  const full = vi.spyOn(opfs, 'saveMatchDocument').mockRejectedValue(new Error('disk full'))
  found = (pair) => {
    turns.free() // no checkpoint is saved for the next pair to wait for
    if (cancel && pair === 'cd') stopped = true
    return 120
  }
  await run(await open(), imgs, settings)
  full.mockImplementation(save)
  stopped = false
  found = () => 120
  const store = await open()
  expect(good(await contents(store))).toBe(6) // of the first run
  const resume = await opfs.loadRunJournal(PROJECT, 'match')
  expect(resume).toMatchObject({ phase: 'pairs', done: [] })
  await run(store, imgs, { ...settings, resume })
  expect(Object.values(await contents(store)).map((e) => e.inlierCount)).toEqual(Array(6).fill(120))
  await retryPersistence()
})

it('Retry saves the matches as they are then', async () => {
  const store = await open()
  const save = opfs.saveMatchDocument
  const full = vi.spyOn(opfs, 'saveMatchDocument').mockRejectedValue(new Error('disk full'))
  await store.importMatches([{ uuidA: 'a', uuidB: 'b', matches: [[1, 2]] }])
  await expect(flushPersistence()).rejects.toThrow('disk full')
  full.mockImplementation(save)
  store.getMatch('a', 'b').enabled = false
  await retryPersistence()
  expect(await contents(await open())).toEqual(await contents(store))
  // And the store reads and saves on from what Retry wrote.
  await store.importMatches([{ uuidA: 'a', uuidB: 'c', matches: [[3, 4]] }])
  expect(Object.keys(await contents(await open()))).toEqual(['a--b', 'a--c'])
})

it('tests a pair again once, also over later runs that keep its result', async () => {
  const imgs = await photos(3)
  // b–c comes close to the threshold, in the larger sample too.
  found = (pair, how) => (pair !== 'bc' ? 150 : how === 'sample' ? 6 : 7)
  const near = { subsetGateRescueDegree: 1 }
  await run(await open(), imgs, near)
  expect(workers.matchDescriptors.mock.calls.length).toBe(2 * 2 + 1 + 1)
  workers.matchDescriptors.mockClear()
  await run(await open(), imgs, { ...near, onlyNewPairs: true })
  expect(workers.matchDescriptors).not.toHaveBeenCalled()
  // It was tested as a near miss: once more when its photos need pairs, by the larger test.
  const few = { subsetGateRescueDegree: 2, onlyNewPairs: true }
  for (const calls of [1, 0]) {
    workers.matchDescriptors.mockClear()
    await run(await open(), imgs, few)
    expect(workers.matchDescriptors).toHaveBeenCalledTimes(calls)
  }
})

it('opens a project whose marks were saved for more pairs than its matches, and says so', async () => {
  const imgs = await photos(4)
  const store = await open()
  await run(store, imgs)
  store.setPairEnabled('c--d', false)
  const expected = await contents(store)
  // As an earlier version left it: marks also of pairs without a result, one of them excluded.
  const none = { status: 'done', rawCount: 0, inlierCount: 0, nMatches: 0, F: null }
  const { flags, hf } = packMatchMarks([{ ...none, enabled: false }, ...store.matchStore.values(), none])
  const { meta, buffers, matchesFile } = await opfs.loadMatchIndex(PROJECT, MATCH_INDEX_KEYS)
  const { gate: _gate, ...columns } = buffers
  await opfs.saveMatchDocument(PROJECT, meta, { ...columns, flags, hf, matches: matchesFile })
  const { entries } = useLog()
  const before = entries.value.length
  const again = await open()
  expect(await contents(again)).toEqual(expected)
  const told = entries.value.slice(before).filter((e) => e.level === 'warn')
  expect(told).toHaveLength(1)
  expect(told[0].message).toMatch(/2 pairs without matches left out, 6 pairs complete, and 1 excluded pair/)
  // The next save writes it whole.
  again.setPairEnabled('c--d', true)
  await again.importMatches([])
  expect(Object.keys(await contents(await open()))).toHaveLength(6)
})

describe('the GPU memory of a run whose device was lost', () => {
  const MiB = 2 ** 20
  // The GPU matcher, whose device is lost under call `loseAt`; `begun`: the limit of each
  // run begun on it.
  let begun, calls, loseAt
  beforeEach(() => {
    begun = []
    calls = 0
    loseAt = Infinity
    noteGpuLoss(null)
    setTuningOverride('compute', ['gpuVramMiB'], 1000)
    vi.spyOn(workers, 'gpuDescribe').mockResolvedValue({ vendor: 'v', architecture: 'a', engine: 'e' })
    vi.spyOn(workers, 'matchGpuEnd').mockResolvedValue(null)
    vi.spyOn(workers, 'matchGpuBegin').mockImplementation(async ({ vramBytes }) => {
      begun.push(vramBytes / MiB)
      return { ok: true, adapter: 'test', budgetBytes: MiB, plannedBytes: MiB, macPerDispatch: 1, geometry: {} }
    })
    vi.spyOn(workers, 'matchDescriptorsGpu').mockImplementation(async ({ idA, idB, descA, descB }) => {
      if (++calls === loseAt) return { lost: 'device lost' }
      if (stopped) throw new Error('matching cancelled')
      const needs = [!descA && idA, !descB && idB].filter(Boolean)
      if (needs.length) return { needs }
      const n = found(uuidsOf(8)[descA[0]] + uuidsOf(8)[descB[0]], descA.length === KEYPOINTS * DIM ? 'full' : 'sample')
      return { matches: Array.from({ length: n }, (_, i) => ({ ia: i, ib: i, dist: 1 })), count: n }
    })
  })
  afterEach(_resetFlagsForTests)
  const onGpu = { useGpu: true, subsetGate: false }

  it('is in the journal, and holds when that run is continued, not when it starts again', async () => {
    const imgs = await photos(4)
    loseAt = 2
    onProgress = (k) => (stopped ||= k >= 3)
    await run(await open(), imgs, onGpu)
    const resume = await opfs.loadRunJournal(PROJECT, 'match')
    expect([begun, resume.vramLimit / MiB]).toEqual([[1000, 500], 500])
    stopped = false
    onProgress = () => {}
    begun = []
    const store = await open()
    await run(store, imgs, { ...onGpu, ratioThreshold: 0.8, resume: structuredClone(resume) })
    await run(store, imgs, { ...onGpu, resume: { ...resume, vramLimit: 5000 * MiB } })
    await run(store, imgs, { ...onGpu, resume })
    expect(begun).toEqual([1000, 1000, 500])
  })

  // How many pairs of each processor a journal has.
  const lettersOf = ({ sides }) => ({ g: sides.split('g').length - 1, c: sides.split('c').length - 1 })

  // The pairs of each processor, by the run's record and its last line.
  const madeBy = (store) => {
    const { backend, made } = store.matchRun.backend
    const line = useLog().entries.value.findLast((e) => /image pairs matched on the GPU/.test(e.message)).message
    // (then how the processor was chosen)
    expect(line.split('; ')[0]).toBe(`${made.gpu} image pairs matched on the GPU, ${made.cpu} on the CPU`)
    return [backend, made.gpu, made.cpu]
  }

  it('waits for a GPU after a second lost device, also when cancelled and continued, and goes back within half again', async () => {
    const imgs = await photos(8)
    turns = { turn() {}, over: () => false, saved() {} } // no pair waits for another
    let given = true // whether the browser gives a GPU
    const begin = workers.matchGpuBegin.getMockImplementation()
    workers.matchGpuBegin.mockImplementation(async (options) =>
      given ? begin(options) : { ok: false, cause: 'no-adapter', reason: 'no WebGPU adapter' },
    )
    // The first two devices are each lost under their third call, and then the browser
    // gives none.
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    const callsOf = []
    let losing = true
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      const device = begun.length
      callsOf[device] = (callsOf[device] ?? 0) + 1
      if (!losing || device > 2 || callsOf[device] < 3) return gpu(args)
      if (device === 2) given = false
      return { lost: 'device lost' }
    })
    // One pair a worker, so that pairs are left to begin once the GPU is back.
    const held = { ...onGpu, gpuPairsInFlight: 1 }
    onProgress = (k) => (stopped ||= k >= 12)
    await run(await open(), imgs, held)
    const resume = await opfs.loadRunJournal(PROJECT, 'match')
    expect([begun, resume.vramLimit / MiB, resume.gpuAway]).toEqual([[1000, 500], 250, true])

    stopped = losing = false
    onProgress = () => {}
    begun = []
    toasts.value = []
    let onCpu = 0
    const cpu = workers.matchDescriptors.getMockImplementation()
    workers.matchDescriptors.mockImplementation(async (...args) => {
      given ||= ++onCpu === 3
      return cpu(...args)
    })
    const store = await open()
    await run(store, imgs, { ...held, resume })
    expect(begun).toEqual([250])
    expect(workers.gpuDescribe.mock.calls.at(-1)[0]).toMatchObject({ again: true })
    const said = toasts.value.map((t) => t.detail.key)
    expect([...new Set(said)]).toEqual(['leftGpu.match.message', 'leftGpu.match.back'])
    const [backend, gpuPairs, cpuPairs] = madeBy(store)
    expect([backend, gpuPairs + cpuPairs]).toEqual(['gpu→wasm', 28])
    expect(gpuPairs).toBeGreaterThan(lettersOf(resume).g)
    expect(await opfs.loadRunJournal(PROJECT, 'match')).toBeNull()
    expect(Object.values(await contents(store)).every((p) => p.matches === 150)).toBe(true)
  })

  it('goes on on the CPU when the GPU fails, saying why at once and the time after the pairs in flight', async () => {
    toasts.value = []
    turns.free()
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (calls >= 5) throw new Error('no buffer')
      return gpu(args)
    })
    let saidAt = null // the pairs matched when the time is said
    onProgress = (k) => (saidAt ??= toasts.value.length > 1 ? k : null)
    const store = await open()
    await run(store, await photos(8), onGpu)
    // After about as many as the CPU has workers, not as many as are in flight.
    expect(saidAt).toBeLessThan(28 - 8)
    expect(toasts.value.map(({ detail: { key, params } }) => [key, params.cause.key, params.known])).toEqual(
      ['no', 'yes'].map((known) => ['leftGpu.match.message', 'leftGpu.cause.gpu-errors', known]),
    )
    const [backend, gpuPairs, cpuPairs] = madeBy(store)
    expect([backend, gpuPairs + cpuPairs]).toEqual(['gpu→wasm', 28])
    // The matches are those of a run on one processor.
    expect(Object.values(await contents(store)).every((p) => p.matches === 150)).toBe(true)
  })

  it('asks for the GPU again when it is continued, and counts the pairs of both parts', async () => {
    const imgs = await photos(8) // more pairs than are matched at once
    onProgress = (k) => (stopped ||= k >= 2)
    await run(await open(), imgs, { useGpu: false, subsetGate: false })
    const resume = await opfs.loadRunJournal(PROJECT, 'match')
    stopped = false
    onProgress = () => {}
    turns.free()
    const store = await open()
    await run(store, imgs, { ...onGpu, resume })
    expect(begun).toHaveLength(1)
    const [backend, gpuPairs, cpuPairs] = madeBy(store)
    expect([backend, gpuPairs + cpuPairs, lettersOf(resume)]).toEqual(['gpu+wasm', 28, { g: 0, c: cpuPairs }])
    expect(gpuPairs).toBeGreaterThan(0)
  })

  it.each([
    ['why, where it was on the GPU', true, 'too-small', ['leftGpu.cause.too-small', 'leftGpu.cause.too-small']],
    ['nothing of it, where it never was', false, 'no-adapter', []],
  ])('says of a continued run that gets no GPU %s, and counts no pair twice', async (_, useGpu, cause, told) => {
    const imgs = await photos(8)
    turns.free()
    onProgress = (k) => (stopped ||= k >= 10)
    await run(await open(), imgs, { ...onGpu, useGpu })
    const resume = await opfs.loadRunJournal(PROJECT, 'match')
    const kept = resume.done.length
    expect(lettersOf(resume)).toEqual(useGpu ? { g: kept, c: 0 } : { g: 0, c: kept })
    stopped = false
    onProgress = () => {}
    toasts.value = []
    workers.matchGpuBegin.mockResolvedValue({ ok: false, cause, reason: 'given' })
    const store = await open()
    await run(store, imgs, { ...onGpu, resume })
    expect(toasts.value.map((t) => t.detail.params.cause.key)).toEqual(told)
    expect(madeBy(store)).toEqual(useGpu ? ['gpu+wasm', kept, 28 - kept] : ['wasm', 0, 28])
  })

  // The GPU works in the pair loop, and no more in the pass after it. [the pairs of each
  // processor in the end, and the CPU's when it is stopped]
  it.each([
    [
      'the gate rescue',
      { subsetGate: true, subsetGateRescueDegree: 2 },
      (pair, how) => (how === 'sample' && pair.includes('e') ? 1 : 150),
      ...[6, 4, 2],
    ],
    [
      // a–c is weak, does worse in the repair and keeps its first result.
      'bridge repair',
      { subsetGate: false, repairSplits: true, minMatches: 30 },
      (pair, how) => (pair === 'ac' && how !== 'repair' ? 20 : /ab|[cde]{2}/.test(pair) ? 150 : 5),
      ...[5, 5, 1],
    ],
  ])('counts a pair that %s matches again once, also when it stops there and is continued', async (_, ...row) => {
    const [settings, finds, onTheGpu, onTheCpu, then] = row
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    const cpu = workers.matchDescriptors.getMockImplementation()
    // `dies`: after these answers the tab does, once a save for another reason has written them.
    const whole = async (imgs, { answers = Infinity, resume = null, dies = false } = {}) => {
      let after = !!resume
      let dead
      const death = new Promise((resolve) => (dead = resolve))
      onProgress = (_k, _n, _label, _f, phase) => (after ||= phase !== 'pairs')
      workers.matchDescriptorsGpu.mockImplementation(async (args) => {
        if (after) throw new Error('no buffer')
        return gpu(args)
      })
      workers.matchDescriptors.mockImplementation((dA, ...rest) => {
        if (after && dA.length === KEYPOINTS * DIM && --answers < 0) {
          if (!dies) stopped = true
          else if (answers === -1) store.importMatches([{ uuidA: 'x', uuidB: 'y', matches: [[1, 1]] }]).then(dead)
          if (dies) return new Promise(() => {})
        }
        return cpu(dA, ...rest)
      })
      turns.free()
      const store = await open()
      await Promise.race([run(store, imgs, { useGpu: true, ...settings, resume }), death])
      return store
    }
    found = finds
    const store = await whole(await photos(5))
    expect(madeBy(store)).toEqual(['gpu→wasm', onTheGpu, onTheCpu])
    const expected = await contents(store)

    for (const dies of [false, true]) {
      vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
      const imgs = await photos(5)
      const held = vi.spyOn(ledger, 'hold')
      await whole(imgs, { answers: 2, dies })
      for (const [tag] of [...held.mock.calls]) ledger.hold(tag) // a dead tab holds no memory
      const resume = await opfs.loadRunJournal(PROJECT, 'match')
      expect([resume.phase, resume.sides.length, lettersOf(resume).c]).toEqual(['post', 10, then])
      stopped = false
      const again = await whole(imgs, { resume })
      expect(madeBy(again)).toEqual(['gpu→wasm', onTheGpu, onTheCpu])
      const { 'x--y': _added, ...pairs } = await contents(again)
      expect(pairs).toEqual(expected)
    }
  })

  it('does not say it is back where every pair left is under way on the CPU already', async () => {
    const imgs = await photos(8)
    turns = { turn() {}, over: () => false, saved() {} } // no pair waits for another
    let give
    const given = new Promise((resolve) => (give = resolve))
    const begin = workers.matchGpuBegin.getMockImplementation()
    workers.matchGpuBegin.mockImplementation(async (options) => {
      if (options.again) await given
      return begin(options)
    })
    // The first two devices are each lost under their third call.
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    const callsOf = []
    let sentAfter = 0,
      back = false
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (back) sentAfter++
      const device = begun.length
      callsOf[device] = (callsOf[device] ?? 0) + 1
      return device > 2 || callsOf[device] < 3 ? gpu(args) : { lost: 'device lost' }
    })
    // The GPU is given once the CPU has all that is left, and answers after that.
    let onCpu = 0
    const cpu = workers.matchDescriptors.getMockImplementation()
    workers.matchDescriptors.mockImplementation(async (...args) => {
      const res = await cpu(...args)
      if (++onCpu === 24) {
        back = true
        give()
      }
      if (onCpu > 2) await given.then(() => new Promise((resolve) => setImmediate(resolve)))
      return res
    })
    toasts.value = []
    const store = await open()
    await run(store, imgs, onGpu) // with the usual number of pairs in flight
    expect(sentAfter).toBe(0)
    expect(toasts.value.map((t) => t.detail.key)).not.toContain('leftGpu.match.back')
    expect(madeBy(store)[2]).toBeGreaterThan(20)
  })

  it('takes over neither the wait nor the limit of a stopped run that it does not continue', async () => {
    const imgs = await photos(8)
    turns.free()
    onProgress = (k) => (stopped ||= k >= 3)
    await run(await open(), imgs, onGpu)
    const stoppedRun = await opfs.loadRunJournal(PROJECT, 'match')
    stopped = false
    onProgress = () => {}
    begun = []
    toasts.value = []
    const resume = { ...stoppedRun, key: 'of other inputs', gpuAway: true, vramLimit: 250 * MiB }
    await run(await open(), imgs, { ...onGpu, resume })
    expect(begun).toEqual([1000])
    expect(workers.matchGpuBegin.mock.calls.at(-1)[0].again).toBeUndefined()
    expect(toasts.value).toEqual([])
  })

  it('records in the journal the processors of the matches as they are written, not as they are once written', async () => {
    turns = { turn() {}, over: () => false, saved() {} } // no pair waits for another
    // The gate stops each pair of photo e, which the pass after the pairs matches again, on
    // the CPU: the GPU fails there.
    found = (pair, how) => (how === 'sample' && pair.includes('e') ? 1 : 150)
    let after = false
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (after) throw new Error('no buffer')
      return gpu(args)
    })
    // A save of the matches reads them before any of those four pairs is done, and ends once
    // three are; the fourth ends once the journal has followed that save.
    let read, written, journaled, sides
    const reading = new Promise((resolve) => (read = resolve))
    const write = new Promise((resolve) => (written = resolve))
    const followed = new Promise((resolve) => (journaled = resolve))
    const store = await open()
    const save = opfs.saveMatchDocument
    let answers = 0
    const cpu = workers.matchDescriptors.getMockImplementation()
    workers.matchDescriptors.mockImplementation(async (dA, ...rest) => {
      const res = await cpu(dA, ...rest)
      if (!after || dA.length !== KEYPOINTS * DIM) return res
      const n = ++answers
      await reading
      if (n === 4) await followed
      return res
    })
    const journalSaved = opfs.saveRunJournal.getMockImplementation()
    opfs.saveRunJournal.mockImplementation(async (project, journal) => {
      await journalSaved(project, journal)
      if (answers === 4 && sides === undefined) {
        sides = lettersOf(journal).c
        journaled()
      }
    })
    onProgress = (k, _n, _label, _f, phase) => {
      after ||= phase !== 'pairs'
      if (phase === 'rescue' && k === 3) written()
      if (phase !== 'rescue' || k !== 0) return
      vi.spyOn(opfs, 'saveMatchDocument').mockImplementationOnce(async (...args) => {
        read()
        const done = await save(...args)
        await write
        return done
      })
      store.importMatches([{ uuidA: 'x', uuidB: 'y', matches: [[1, 1]] }]).catch(() => {})
    }
    await run(store, await photos(5), { ...onGpu, subsetGate: true, subsetGateRescueDegree: 2 })
    expect(sides).toBe(0)
  })

  it('has the processors of the pairs matched again in its journal before a pass that detects photos', async () => {
    const imgs = (await photos(6)).map((im) => ({ ...im, detectScale: 0.5, meta: { width: 100, height: 100 } }))
    found = (pair) => (/[a-d]{2}|ef/.test(pair) ? 150 : 10)
    turns.free()
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    let inRepair = false
    onProgress = (_k, _n, _label, _f, phase) => (inRepair ||= phase !== 'pairs')
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (inRepair) throw new Error('no buffer')
      return gpu(args)
    })
    const store = await open()
    const planned = [] // the journal's pairs of the CPU when the pass begins
    vi.spyOn(useImagesStore(), 'detectAll').mockImplementation(async () => void (stopped = true))
    const save = opfs.saveRunJournal.getMockImplementation()
    opfs.saveRunJournal.mockImplementation((project, journal) => {
      if (journal.phase === 'post') planned.push(lettersOf(journal).c)
      return save(project, journal)
    })
    await run(store, imgs, { ...onGpu, repairSplits: true, turnSearch: false })
    expect([planned[0], planned.at(-1) > 0]).toEqual([0, true])
  })

  it('holds for the photos matched again inside the run', async () => {
    const imgs = (await photos(6)).map((im) => ({ ...im, detectScale: 0.5, meta: { width: 100, height: 100 } }))
    found = (pair) => (/[a-d]{2}|ef/.test(pair) ? 150 : 10) // e and f stay apart, also after bridge repair
    loseAt = 2
    const store = await open()
    const again = vi.spyOn(useImagesStore(), 'detectAll').mockResolvedValue()
    await run(store, imgs, { ...onGpu, repairSplits: true, turnSearch: false })
    expect(again).toHaveBeenCalledOnce()
    expect(begun).toEqual([1000, 500, 500])
  })

  it('is what the run leaves of the memory where the GPU shares it', async () => {
    setTuningOverride('compute', ['gpuVramMiB'], undefined)
    setTuningOverride('memory', ['sharedGpuBytes'], 1)
    vi.spyOn(workers, 'gpuProbeVram').mockResolvedValue({ usableVramBytes: 2048 * MiB, atLeast: true })
    const working = { memBudgetBytes: 100 * MiB, memWorkingBytes: 100 * MiB, memCapacityBytes: 1224 * MiB }
    await run(await open(), await photos(3), { ...onGpu, ...working })
    // 200 MiB beside the tab's own 1 GiB, of which the pairs in flight take a part.
    expect(begun[0]).toBeGreaterThan(100)
    expect(begun[0]).toBeLessThan(200)
  })
})

// A computer with a GPU, as the page sees it. The GPU matcher and the CPU's are stand-ins,
// each pair's check on the CPU taking a worker 200 ms.
describe('the processor of a matching run', () => {
  const geometry = { tileA: 64, tileB: 64, workgroup: '16×16', microTile: '4×4', kChunk: 4 }
  // (as many pairs in flight as workers, so that most are sent after the check)
  const onGpu = { useGpu: true, subsetGate: false, gpuPairsInFlight: 1 }
  let gpuMs, gpuPairs, cpuPairs, cpuAvoids, verifyAvoids

  beforeEach(() => {
    navigator.hardwareConcurrency = 16
    // Each answer of the GPU a second after the one before it, its queue full.
    let clock = 0
    noteGpuLoss(null)
    setTuningOverride('compute', ['gpuVramMiB'], 1000)
    gpuPairs = []
    cpuPairs = []
    cpuAvoids = []
    verifyAvoids = []
    vi.spyOn(workers, 'warmMatcher').mockResolvedValue(true)
    vi.spyOn(workers, 'gpuDescribe').mockResolvedValue({ vendor: 'v', architecture: 'a', engine: 'e' })
    vi.spyOn(workers, 'matchGpuEnd').mockResolvedValue(null)
    vi.spyOn(workers, 'matchGpuBegin').mockResolvedValue({ ok: true, geometry, adapter: 'v a', budgetBytes: 1 })
    // Every descriptor of a photo is its place in the list.
    const pairOf = (dA, dB) => uuidsOf(8)[dA[0]] + uuidsOf(8)[dB[0]]
    const sent = new Map()
    vi.spyOn(workers, 'matchDescriptorsGpu').mockImplementation(async ({ idA, idB, descA, descB }) => {
      if (descA) sent.set(idA, descA)
      if (descB) sent.set(idB, descB)
      const pair = pairOf(sent.get(idA), sent.get(idB))
      gpuPairs.push(pair)
      const matches = Array.from({ length: found(pair, 'full') }, (_, i) => ({ ia: i, ib: i, dist: 1 }))
      return { matches, count: matches.length, gpuMs, at: (clock += 1000), waiting: 31 }
    })
    const cpu = workers.matchDescriptors.getMockImplementation()
    workers.matchDescriptors.mockImplementation((dA, dB, opts, hooks) => {
      cpuPairs.push(pairOf(dA, dB))
      cpuAvoids.push(hooks?.avoidWorker)
      hooks?.onTiming?.({ postMessageMs: 0, workerMs: 200, roundTripMs: 200 })
      return cpu(dA, dB, opts, hooks)
    })
    const verify = workers.verifyPointPairs.getMockImplementation()
    workers.verifyPointPairs.mockImplementation((ptsA, ptsB, opts, hooks) => {
      verifyAvoids.push(hooks?.avoidWorker)
      return verify(ptsA, ptsB, opts, hooks)
    })
  })
  afterEach(_resetFlagsForTests)

  const backendOf = (store) => store.matchRun.backend
  const logged = () => useLog().entries.value.map((e) => e.message)
  const lastLine = () => logged().findLast((m) => m.includes('image pairs matched on the GPU'))
  const allEqual = async (store) => Object.values(await contents(store)).every((p) => p.matches === 150)
  // The notice is said again once the time that is left is known.
  const causes = () => [...new Set(toasts.value.map((t) => t.detail.params.cause.key))]

  it.each([
    // [case, the GPU's time for the checked pair, the run's processor after the check]
    ['moves to a CPU that the check shows as clearly faster', 10_000, 'cpu-faster'],
    ['stays on a GPU that is faster', 0.01, 'gpu-faster'],
  ])('%s, and matches every pair once', async (_, ms, reason) => {
    gpuMs = ms
    toasts.value = []
    const store = await open()
    await run(store, await photos(8), onGpu)
    const { backend, made } = backendOf(store)
    const moved = reason === 'cpu-faster'
    expect(backend).toBe(moved ? 'gpu+wasm' : 'gpu')
    expect([made.gpu + made.cpu, made.cpu > 0]).toEqual([28, moved])
    // The checked pair alone on both processors.
    expect([gpuPairs.length + cpuPairs.length, new Set([...gpuPairs, ...cpuPairs]).size]).toEqual([29, 28])
    expect(await allEqual(store)).toBe(true)
    expect(causes()).toEqual(moved ? ['leftGpu.cause.cpu-faster'] : [])
    // Half of the 16 threads count, of the 8 pairs side by side.
    expect(logged().findLast((m) => m.startsWith('Weighed'))).toContain('counted for 8 workers')
    expect(lastLine()).toContain(`(reason ${reason})`)
    expect(lastLine()).toContain('adapter v a')
    // The check keeps off the GPU's worker; after a move nothing does, verification included.
    expect(cpuAvoids[0]).toBe(workers.GPU_MATCH_WORKER)
    expect(cpuAvoids.slice(1).every((w) => w === undefined)).toBe(true)
    expect(verifyAvoids.at(-1)).toBe(moved ? undefined : workers.GPU_MATCH_WORKER)
  })

  it('counts no more workers than the computer has cores', async () => {
    gpuMs = 10_000
    navigator.hardwareConcurrency = 6
    await run(await open(), await photos(8), onGpu)
    expect(logged().findLast((m) => m.startsWith('Weighed'))).toContain('counted for 3 workers')
  })

  it('remembers nothing of it: the next run starts on the GPU and weighs again', async () => {
    gpuMs = 10_000
    const imgs = await photos(8)
    await run(await open(), imgs, onGpu)
    workers.matchGpuBegin.mockClear()
    gpuPairs = []
    gpuMs = 0.01
    const store = await open()
    await run(store, imgs, onGpu)
    expect([workers.matchGpuBegin.mock.calls.length, gpuPairs.length, backendOf(store).backend]).toEqual([1, 28, 'gpu'])
  })

  it('keeps the runs inside it where it was weighed to, and says so once', async () => {
    gpuMs = 10_000
    setTuningOverride('compute', ['matchMinAnswers'], 2)
    // Photos e and f stay apart, so that they are detected again and matched again.
    const imgs = (await photos(6)).map((im) => ({ ...im, detectScale: 0.5, meta: { width: 100, height: 100 } }))
    found = (pair) => (/[a-d]{2}|ef/.test(pair) ? 150 : 10)
    const store = await open()
    const again = vi.spyOn(useImagesStore(), 'detectAll').mockResolvedValue()
    toasts.value = []
    await run(store, imgs, { ...onGpu, repairSplits: true, turnSearch: false })
    expect(again).toHaveBeenCalledOnce()
    expect(workers.matchGpuBegin).toHaveBeenCalledTimes(1)
    expect(causes()).toEqual(['leftGpu.cause.cpu-faster'])
    expect(logged()).toContain('Backend = WASM (CPU), as the matching run was weighed (reason cpu-faster)')
    // The run inside names the adapter that was weighed.
    expect(lastLine()).toContain('adapter v a, ')
    expect(lastLine()).toContain('(reason cpu-faster)')
  })

  it.each([
    ['gpu', 10_000, ['gpu', 28, 0]],
    ['cpu', 0.01, ['wasm', 0, 28]],
  ])('follows compute.force.match = %s, whatever the check says', async (value, ms, expected) => {
    gpuMs = ms
    setTuningOverride('compute', ['force', 'match'], value)
    const store = await open()
    await run(store, await photos(8), onGpu)
    const { backend, made } = backendOf(store)
    expect([backend, made.gpu, made.cpu]).toEqual(expected)
    expect(lastLine()).toContain('(reason forced)')
    // Of the CPU alone no adapter is asked, and none is named.
    expect(lastLine().includes('adapter')).toBe(value === 'gpu')
  })

  it.each([
    [
      'a GPU that gives errors',
      () => workers.matchDescriptorsGpu.mockRejectedValue(new Error('no buffer')),
      'gpu-failed',
    ],
    [
      'a GPU that does not take the run',
      () => workers.matchGpuBegin.mockResolvedValue({ ok: false, cause: 'too-small', reason: 'given' }),
      'gpu-too-small',
    ],
  ])('names in its last line the processor that matched, after %s', async (_, fail, reason) => {
    fail()
    turns.free()
    await run(await open(), await photos(8), onGpu)
    expect(lastLine()).toContain('8 workers, 1 at a time in each')
    expect(lastLine()).toContain(`(reason ${reason})`)
  })
})
