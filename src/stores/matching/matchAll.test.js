// A matching run over the real stores and an in-memory storage, saved and reopened. The
// matchers are fakes that answer by the pair: each pair has its own number of matches, and
// is accepted, weak or rejected by it.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import * as opfs from '../../utils/opfs.js'
import * as workers from '../../workers/computeClient.js'
import { keypointsFromObjects } from '../../core/features/keypoints.js'
import { packMatchDocument } from '../../core/features/matchStorage.js'
import { getSubDir, writeBin } from '../../utils/opfs/base.js'
import { memoryDirectory, storageNavigator } from '../testOpfs.js'
import { setTuningOverride } from '../tuningOverrides.js'
import { useImagesStore } from '../useImagesStore.js'
import { useMatchesStore } from '../useMatchesStore.js'
import { useProjectsStore } from '../useProjectsStore.js'

const PROJECT = 'p1'
const KEYPOINTS = 700 // more than the subset gate samples
const DIM = 128
const GATE_PASSES = 8 // the matches in the gate's samples that let a pair go on
const F = [
  [0, -0.3, 0.2],
  [0.4, 0, -1.1],
  [-0.25, 0.9, 0.05],
]
const uuidsOf = (n) => [...'abcdefgh'.slice(0, n)]
const idsOf = (n) => uuidsOf(n).flatMap((a, i) => uuidsOf(n).slice(i + 1).map((b) => `${a}--${b}`)) // prettier-ignore

// What the matcher finds in a pair (0 and 1: its photos' places) and what RANSAC keeps of it.
const rawOf = (a, b) => 150 + 7 * Math.min(a, b) + Math.max(a, b)
const verdictOf = (raw) => {
  const inliers = [raw, 20, 0][raw % 3] // accepted, weak, rejected
  return inliers
    ? { F, inlierCount: inliers, hInlierCount: 0, inlierMask: Float32Array.from({ length: raw }, (_, i) => +(i < inliers)) } // prettier-ignore
    : null
}
const answer = (a, b, more = 0) => matchesOf(rawOf(a, b) + more)
const matchesOf = (raw) => {
  return { matches: Array.from({ length: raw }, (_, i) => ({ ia: i, ib: i, dist: 1 })), count: raw, ms: 1 }
}

// The photo a descriptor buffer is of: its first value.
const photoOf = (desc) => (desc instanceof Uint8Array ? desc[0] : Math.round(desc[0] * 256))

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
    saved({ phase }) {
      inPairs = phase === 'pairs'
      waiting.delete(waiting.keys().next().value)
      next()
    },
  }
}

// `found(pair, inFull)`: what the CPU finds in a pair (the photos' letters), of the gate's
// samples or in full, in the place of the pair's own number.
let gpuCalls, gpuFails, cpuFinds, found, stopAfter, stopped, turns
const open = async () => {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.currentProjectId = PROJECT
  const store = useMatchesStore()
  await store.restore({ projectId: PROJECT })
  return store
}

beforeEach(() => {
  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  gpuCalls = 0
  gpuFails = () => false
  cpuFinds = 0
  found = null
  stopAfter = Infinity
  stopped = false
  turns = inTurns()
  const saveJournal = opfs.saveRunJournal
  vi.spyOn(opfs, 'saveRunJournal').mockImplementation(async (project, journal) => {
    await saveJournal(project, journal)
    turns.saved(journal)
  })
  const orCancelled = (value) => {
    if (stopped) throw new Error('matching cancelled')
    return value
  }
  const matched = async (a, b, more = 0) => {
    await turns.turn(`${a} ${b}`)
    if (stopAfter === 0) stopped = true
    return orCancelled(answer(a, b, more))
  }
  vi.spyOn(workers, 'matchGpuBegin').mockResolvedValue({
    ok: true,
    adapter: 'test gpu',
    budgetBytes: 2 ** 30,
    macPerDispatch: 2 ** 33,
    geometry: {},
  })
  vi.spyOn(workers, 'matchGpuEnd').mockResolvedValue(null)
  vi.spyOn(workers, 'matchDescriptorsGpu').mockImplementation(async ({ idA, idB }) => {
    if (gpuFails(++gpuCalls)) throw new Error('device lost')
    const all = uuidsOf(8)
    return { ...(await matched(all.indexOf(idA), all.indexOf(idB))), nA: KEYPOINTS, nB: KEYPOINTS }
  })
  vi.spyOn(workers, 'matchDescriptors').mockImplementation(async (dA, dB) => {
    const [a, b] = [photoOf(dA), photoOf(dB)]
    if (!found) return matched(a, b, cpuFinds)
    const inFull = dA.length === KEYPOINTS * DIM
    const n = found(uuidsOf(8)[a] + uuidsOf(8)[b], inFull)
    const turn = turns.turn(`${a} ${b}`)
    if (inFull || n < GATE_PASSES) await turn // this answer ends the pair
    return matchesOf(n)
  })
  vi.spyOn(workers, 'verifyPointPairs').mockImplementation(async (ptsA) => orCancelled(verdictOf(ptsA.length / 2)))
})
afterEach(() => {
  setTuningOverride('compute', ['force', 'match'], undefined)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// The records of `n` photos, their features saved with `floats` or stored-byte descriptors.
async function photos(n, { floats = false, ...record } = {}) {
  const kps = keypointsFromObjects(
    Array.from({ length: KEYPOINTS }, (_, i) => ({ x: (i % 35) * 50, y: Math.floor(i / 35) * 50, nx: 0, ny: 0 })),
  )
  for (const [i, uuid] of uuidsOf(n).entries()) {
    await opfs.saveKeypoints(PROJECT, uuid, kps)
    const values = new (floats ? Float32Array : Uint8Array)(KEYPOINTS * DIM).fill(floats ? i / 256 : i)
    await opfs.saveDescriptors(PROJECT, uuid, values)
  }
  return uuidsOf(n).map((uuid) => ({
    id: `id-${uuid}`,
    uuid,
    name: `${uuid}.jpg`,
    kpStatus: 'done',
    kpCount: KEYPOINTS,
    descDim: DIM,
    descNorm: 'root',
    ...record,
  }))
}

const SETTINGS = { strategy: 'exhaustive', subsetGate: false, repairSplits: false, useGpu: true, _journalMs: 0 }
const run = (store, imgs, { resume = null, ...settings } = {}) =>
  store.matchAll(
    imgs,
    { ...SETTINGS, ...settings },
    (done) => {
      if (done >= stopAfter) stopped = true
    },
    () => stopped,
    { resume },
  )

// The pairs in the order of the store, each with all that a project keeps of it.
const contents = async (store) => {
  const out = []
  for (const [pid, e] of store.matchStore) {
    const { status, rawCount, inlierCount, enabled, weak, hfRatio = null, gated = false } = e
    const matches = [...(await store.readPairMatches(pid))]
    out.push([
      pid,
      { status, rawCount, inlierCount, enabled, weak, hfRatio, gated, hasF: !!e.F, matches: matches.length / 2 },
    ])
  }
  return out
}
const force = (side) => setTuningOverride('compute', ['force', 'match'], side)

describe('the place of a pair in the store', () => {
  it.each([
    // [name, the forced processor, what fails on the GPU, the pairs of the GPU and the CPU]
    ['of a split', 'both', () => false, { gpu: 10, cpu: 11 }],
    ['of a GPU', 'gpu', () => false, { gpu: 21, cpu: 0 }],
    // Every pair is the CPU's, also those in the lanes of the GPU: it is lost before its
    // first pair has been checked.
    ['of a GPU lost after its first call', null, (call) => call > 1, { gpu: 0, cpu: 21 }],
  ])('is that of the list in a run %s, and a reopened project holds the same', async (_name, side, fails, units) => {
    const imgs = await photos(7)
    if (side) force(side)
    gpuFails = fails
    const store = await open()
    await run(store, imgs)
    expect(store.matchRun.backend.units).toEqual(units)
    const matched = await contents(store)
    expect(matched.map(([pid]) => pid)).toEqual(idsOf(7))
    // The saved columns stand in one order: a checkpoint wrote some, the end of the run others.
    expect(await contents(await open())).toEqual(matched)
  })

  it.each([
    ['a split', 'both', {}],
    ['a split of descriptors in floats, which each processor matches its own way', 'both', {}, { floats: true }],
    ['a run on the GPU', 'gpu', {}],
    ['a run of the pairs of one photo, beside those in the store', 'gpu', { onlyIds: ['id-c'] }],
  ])('is the same after a stop and Continue, as is the pair: %s', async (_name, side, settings, how) => {
    if (how) cpuFinds = 1
    const imgs = await photos(6, how)
    force(side)
    // The selection's pairs are matched into a store that holds all pairs.
    const start = async () => {
      vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
      await photos(6, how)
      const store = await open()
      if (settings.onlyIds) await run(store, imgs)
      return store
    }
    const whole = await start()
    await run(whole, imgs, settings)
    const expected = await contents(whole)

    // What is in flight at the stop is lost, as a Cancel ends the workers.
    for (const pairs of [0, 1, 4]) {
      const stopping = await start()
      stopAfter = pairs
      await run(stopping, imgs, settings)
      stopAfter = Infinity
      stopped = false
      const resume = await opfs.loadRunJournal(PROJECT, 'match')
      const store = await open()
      expect(resume).toMatchObject({ phase: 'pairs', total: settings.onlyIds ? 5 : 15 })
      await run(store, imgs, { ...settings, resume })
      expect(await contents(store)).toEqual(expected)
      expect(await contents(await open())).toEqual(expected)
    }
  })
})

// The last journal that a run of three photos saves, after `change` of what is stored of them.
async function journalAfter(change, settings) {
  vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
  const imgs = await photos(3)
  const store = await open()
  await change(imgs, store)
  opfs.saveRunJournal.mockClear()
  await run(store, imgs, settings)
  return opfs.saveRunJournal.mock.calls.at(-1)[1]
}
it.each([
  // [name, what is stored of the photos, the processor the run stays on]
  ['bytes of every photo', () => {}, undefined],
  [
    'both files of a photo, as a tab that died left them',
    async () => {
      const dir = await getSubDir(PROJECT, 'descriptors')
      await writeBin(dir, 'b.bin', new Float32Array(KEYPOINTS * DIM).fill(1 / 256))
      await writeBin(dir, 'b.u8', new Uint8Array(KEYPOINTS * DIM).fill(1))
    },
    'webgpu',
  ],
  [
    'no file of a photo, floats in memory',
    async (imgs) => {
      await opfs.deleteDescriptors(PROJECT, 'b')
      imgs[1].descriptors = new Float32Array(KEYPOINTS * DIM).fill(1 / 256)
    },
    'webgpu',
  ],
  [
    'no file of a photo, bytes in memory',
    async (imgs) => {
      await opfs.deleteDescriptors(PROJECT, 'b')
      imgs[1].descriptors = new Uint8Array(KEYPOINTS * DIM).fill(1)
    },
    undefined,
  ],
])('takes both processors for equal only with stored bytes: %s', async (_name, change, processor) => {
  expect((await journalAfter(change)).processor).toBe(processor)
})

it('asks nothing of the descriptors of a photo with no pair to match', async () => {
  const last = await journalAfter(
    async (imgs, store) => {
      await run(store, imgs)
      store.matchStore.delete('a--b')
      await opfs.deleteDescriptors(PROJECT, 'c')
    },
    { onlyNewPairs: true },
  )
  expect(last.processor).toBeUndefined()
})

it('a run of floats that lost its GPU goes back to it when it is continued', async () => {
  const imgs = await photos(5, { floats: true })
  const store = await open()
  // The first pair is the GPU's, and every later call fails.
  gpuFails = (call) => call > 1
  stopAfter = 5
  await run(store, imgs)
  const resume = await opfs.loadRunJournal(PROJECT, 'match')
  expect(resume.processor).toBe('webgpu')
  gpuFails = () => false
  stopAfter = Infinity
  stopped = false
  const again = await open()
  await run(again, imgs, { resume })
  expect(again.matchRun.backend.units.gpu).toBeGreaterThan(0)
  expect(again.matchRun.backend.units.cpu).toBe(0)
})

it('a continued run with no pair left puts a store of another order in the order of its list', async () => {
  const imgs = await photos(4)
  const store = await open()
  await run(store, imgs)
  const expected = await contents(store)
  const journal = opfs.saveRunJournal.mock.calls.at(-1)[1]
  expect(journal.phase).toBe('post')
  // As a version that kept the pairs in the order they were taken saved them.
  const pairs = [...store.matchStore].reverse()
  const matches = new Map()
  for (const [pid] of pairs) matches.set(pid, await store.readPairMatches(pid))
  const doc = packMatchDocument(pairs, { matchesOf: (pid) => matches.get(pid) })
  await opfs.saveMatchDocument(PROJECT, doc.meta, { ...doc.buffers, matches: new Blob(doc.matchParts) })
  const again = await open()
  expect([...again.matchStore.keys()]).toEqual(idsOf(4).reverse())
  await run(again, imgs, { resume: journal })
  expect(await contents(again)).toEqual(expected)
  expect(await contents(await open())).toEqual(expected)
})

it('keeps the processor of descriptors in floats in the journal, and no share of stored bytes', async () => {
  const journals = vi.spyOn(opfs, 'saveRunJournal')
  for (const floats of [true, false]) {
    journals.mockClear()
    vi.stubGlobal('navigator', storageNavigator(memoryDirectory()))
    await run(await open(), await photos(4, { floats }))
    const last = journals.mock.calls.at(-1)[1]
    expect([last.processor, last.split]).toEqual([floats ? 'webgpu' : undefined, undefined])
  }
})

it('matches the photos detected again after bridge repair on the GPU too', async () => {
  // a–d hold together, e–f stand apart.
  const small = { detectScale: 0.4, detectSettings: { maxDim: 400 }, meta: { width: 1000, height: 1000 } }
  const imgs = await photos(6, small)
  const apart = (p) => p >= 4
  const found = (a, b) => (apart(a) === apart(b) ? 150 : 0)
  const matches = (n) => ({ ...answer(0, 0), matches: answer(0, 0).matches.slice(0, n) })
  workers.matchDescriptorsGpu.mockImplementation(async ({ idA, idB }) => {
    gpuCalls++
    const all = uuidsOf(6)
    return { ...matches(found(all.indexOf(idA), all.indexOf(idB))), nA: KEYPOINTS, nB: KEYPOINTS }
  })
  workers.matchDescriptors.mockImplementation(async (dA, dB) => matches(found(photoOf(dA), photoOf(dB))))
  let before = 0
  const store = await open()
  const detect = vi.spyOn(useImagesStore(), 'detectAll').mockImplementation(async () => {
    before = gpuCalls
  })
  await run(store, imgs, { repairSplits: true })
  expect(detect).toHaveBeenCalledOnce()
  expect(gpuCalls).toBeGreaterThan(before)
})

const GATED = { subsetGate: true, subsetGateMinPairs: 0, useGpu: false }

it.each([
  // [what ends the last pair, its matches in the gate's samples and in full]
  ['the subset gate', 0, 0],
  ['too few raw matches', 150, 5],
])('a reopened project holds every pair when %s ends the last one after a checkpoint', async (_name, gate, full) => {
  const imgs = await photos(3)
  found = (pair, inFull) => (pair === 'bc' ? (inFull ? full : gate) : 150)
  const store = await open()
  await run(store, imgs, { ...GATED, subsetGateRescueDegree: 0, subsetGateNearMiss: 0 })
  const matched = await contents(store)
  expect(matched).toHaveLength(3)
  expect(new Map(matched).get('b--c').inlierCount).toBe(0)
  expect(await contents(await open())).toEqual(matched)
})

it('a gated run killed after its pairs rescues the same pairs when it is continued', async () => {
  const imgs = await photos(4)
  // The gate stops each pair of photo d, whose full match is good.
  found = (pair, inFull) => (!inFull && pair.includes('d') ? 1 : 150)
  const whole = await open()
  await run(whole, imgs, GATED)
  const expected = await contents(whole)
  expect(new Map(expected).get('a--d')).toMatchObject({ gated: false, inlierCount: 150 })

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
    run(killed, imgs, GATED)
  })
  opfs.saveRunJournal.mockImplementation(save)
  const store = await open()
  expect(new Map(await contents(store)).get('a--d')).toMatchObject({ gated: true, inlierCount: 0 })
  await run(store, imgs, { ...GATED, resume: await opfs.loadRunJournal(PROJECT, 'match') })
  expect(await contents(store)).toEqual(expected)
})
