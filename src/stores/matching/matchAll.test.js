import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectsStore } from '../useProjectsStore.js'
import { useMatchesStore } from '../useMatchesStore.js'
import * as opfs from '../../utils/opfs.js'
import * as workers from '../../workers/computeClient.js'
import { useLog } from '../../composables/useLog.js'
import { keypointsFromObjects } from '../../core/features/keypoints.js'

// Whole runs with a GPU whose answers the test plants: the check of the first pair on the
// CPU runs beside the other pairs, and whatever it does not bear out is never kept.

const NAMES = ['a', 'b', 'c', 'd']
const KEYPOINTS = 320 // over 1.5 × the subset gate's sample, so the gate runs
const images = NAMES.map((uuid) => ({ uuid, name: uuid, kpStatus: 'done', kpCount: KEYPOINTS, descDim: 128 }))
const keypoints = keypointsFromObjects(
  Array.from({ length: KEYPOINTS }, (_, i) => ({ x: (i % 20) * 50, y: Math.floor(i / 20) * 50, nx: 0, ny: 0 })),
)
const matches = (n, off = 0) => Array.from({ length: n }, (_, i) => ({ ia: i, ib: i + off, dist: 1 }))
// What a correct matcher finds: `n` matches by kind, the same on both backends.
const truth = (kind) => matches(kind === 'gate' ? 30 : 40)
const SETTINGS = {
  strategy: 'exhaustive',
  useGpu: true,
  sceneType: 'object',
  subsetGateMinPairs: 1,
  subsetGateRescueDegree: 0,
  bridgeRounds: 0,
  _journalMs: 0,
}

let world
// What storage holds: the last saved match document and every saved journal.
let disk, journals

function reset(planted = {}) {
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.currentProjectId = 'gpu-check'
  projects.persistenceAvailable = true
  world = {
    cpu: truth,
    gpu: (kind, pair) => world.cpu(kind, pair),
    // Set to a promise's resolver by holdCheck(): the check's WASM half waits for it.
    checkHeld: null,
    onCpu: () => {},
    cpuCalls: 0,
    ...planted,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  disk = null
  journals = []
  vi.spyOn(opfs, 'appendLog').mockResolvedValue()
  vi.spyOn(opfs, 'loadKeypoints').mockResolvedValue(keypoints.data)
  vi.spyOn(opfs, 'loadColors').mockResolvedValue(null)
  // Every row of an image holds its index, so a WASM call says which pair it is.
  vi.spyOn(opfs, 'loadDescriptors').mockImplementation(async (_p, uuid) =>
    new Uint8Array(KEYPOINTS * 128).fill(NAMES.indexOf(uuid) + 1),
  )
  vi.spyOn(opfs, 'saveMatchDocument').mockImplementation(async (_p, meta, buffers) => {
    disk = { meta, buffers }
    return {}
  })
  vi.spyOn(opfs, 'loadMatchIndex').mockImplementation(async () =>
    disk ? { ...disk, files: {}, matchesFile: disk.buffers.matches } : null,
  )
  vi.spyOn(opfs, 'saveRunJournal').mockImplementation(async (_p, j) => void journals.push(structuredClone(j)))
  vi.spyOn(opfs, 'deleteRunJournal').mockResolvedValue()

  vi.spyOn(workers, 'matchGpuBegin').mockResolvedValue({
    ok: true,
    adapter: 'test gpu',
    budgetBytes: 2 ** 30,
    macPerDispatch: 2 ** 33,
    geometry: { tileA: 64, tileB: 64, workgroup: '16×16', microTile: '4×4', kChunk: 16 },
  })
  reset()
  vi.spyOn(workers, 'matchGpuEnd').mockResolvedValue(null)
  vi.spyOn(workers, 'matchDescriptorsGpu').mockImplementation(async ({ idA, idB }) => {
    const kind = idA.includes('@gate') ? 'gate' : 'full'
    const found = world.gpu(kind, `${idA[0]}${idB[0]}`)
    return { matches: found, count: found.length, gpuMs: 1 }
  })
  vi.spyOn(workers, 'matchDescriptors').mockImplementation(async (descA, descB, _o, hooks) => {
    const kind = descA.length === KEYPOINTS * 128 ? 'full' : 'gate'
    const found = world.cpu(kind, `${NAMES[descA[0] - 1]}${NAMES[descB[0] - 1]}`)
    // Only the check's call takes no timing.
    if (!hooks?.onTiming) await world.checkHeld
    else world.onCpu(++world.cpuCalls)
    return { matches: found, count: found.length }
  })
  vi.spyOn(workers, 'verifyPointPairs').mockImplementation(async (ptsA) => ({
    F: [
      [0, -0.3, 0.2],
      [0.4, 0, -1.1],
      [-0.25, 0.9, 0.05],
    ],
    inlierMask: new Float32Array(ptsA.length / 2).fill(1),
    inlierCount: ptsA.length / 2,
    hInlierCount: 0,
  }))
})

function holdCheck() {
  let release
  world.checkHeld = new Promise((resolve) => {
    release = resolve
  })
  return release
}

const run = (settings = {}, { shouldCancel = () => false, resume } = {}) =>
  useMatchesStore().matchAll(images, { ...SETTINGS, ...settings }, () => {}, shouldCancel, { resume })

// The run's matches in the store's order, its totals and its closing line.
async function outcome() {
  const store = useMatchesStore()
  const pairs = []
  for (const [pid, e] of store.matchStore) {
    pairs.push({
      pid,
      status: e.status,
      gated: !!e.gated,
      skipped: !!e.skipped,
      rawCount: e.rawCount,
      inlierCount: e.inlierCount,
      matches: [...(await store.readPairMatches(pid))],
    })
  }
  const { timings, date, backend, settings, ...totals } = store.matchRun ?? {}
  const closing = useLog()
    .entries.value.findLast((l) => /pairs matched in|Matching cancelled/.test(l.message))
    ?.message.replace(/ in [\d.]+ s:/, ':')
  return { pairs, totals, closing }
}

async function cpuRun(planted, settings) {
  reset(planted)
  await run({ ...settings, useGpu: false })
  const result = await outcome()
  reset(planted)
  vi.mocked(workers.verifyPointPairs).mockClear()
  journals = []
  disk = null
  return result
}

// The pairs a saved document holds, in a fresh session.
async function reopened() {
  reset()
  await useMatchesStore().restore({ projectId: 'gpu-check' })
  return [...useMatchesStore().matchStore.keys()]
}

const backends = () => [...useMatchesStore().matchStore.values()].map((e) => e.backends)
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('matching on the GPU while its first pair is checked on the CPU', () => {
  it('uses the other answers at once, keeps nothing of them before the verdict, and equals a CPU run', async () => {
    const reference = await cpuRun()
    const release = holdCheck()
    const running = run()
    await settle()
    const store = useMatchesStore()
    expect(workers.verifyPointPairs).toHaveBeenCalledTimes(4) // every pair but the two checked
    expect([...store.matchStore.values()].map((e) => e.status)).toEqual(Array(6).fill('running'))
    expect(journals.map((j) => [j.phase, j.done])).toEqual([['pairs', []]])
    release()
    await running
    expect(await outcome()).toEqual(reference)
    expect(store.matchRun.backend).toMatchObject({ backend: 'gpu', gpuMatches: { full: 6, gate: 6 } })
    expect(backends()).toEqual(Array(6).fill({ gate: 'gpu', full: 'gpu' }))
  })

  it.each([
    ['at once', false],
    ['after other answers were used', true],
  ])('discards everything when the check fails %s, and counts as a CPU run', async (_when, late) => {
    const reference = await cpuRun()
    world.gpu = () => matches(40, 1)
    const release = holdCheck()
    if (!late) release()
    const running = run()
    await settle()
    release()
    await running
    expect(journals.filter((j) => j.phase === 'post')).toHaveLength(1) // only the redo's
    expect(await outcome()).toEqual(reference)
    expect(useMatchesStore().matchRun.backend).toMatchObject({
      backend: 'gpu→wasm',
      gpuMatches: { full: 0, gate: 0 },
    })
    expect(backends().map((b) => Object.values(b))).toEqual(Array(6).fill(['wasm', 'wasm']))
  })

  it('a full check that fails discards the answers of the gate check that passed', async () => {
    const reference = await cpuRun()
    // The gate of a later pair is wrong too, which the gate's own check cannot see.
    world.gpu = (kind, pair) => (kind === 'full' ? matches(40, 1) : matches(pair === 'bc' ? 2 : 30))
    await run()
    expect(await outcome()).toEqual(reference)
    expect(backends().map((b) => Object.values(b))).toEqual(Array(6).fill(['wasm', 'wasm']))
  })

  it('with no conclusive full check, each pair is compared and takes the CPU result', async () => {
    // 16 matches on the CPU, none on the GPU: too few to judge the GPU by.
    const planted = { cpu: (kind) => matches(kind === 'gate' ? 30 : 16) }
    const reference = await cpuRun(planted)
    world.gpu = (kind) => matches(kind === 'gate' ? 30 : 0)
    await run()
    expect(await outcome()).toEqual(reference)
    // The gate answers of the discarded pass are not counted a second time.
    expect(useMatchesStore().matchRun.backend).toMatchObject({ backend: 'gpu', gpuMatches: { full: 0, gate: 6 } })
  })

  it('a cancel right after the failure saves no answer of the GPU, late ones included', async () => {
    let answerLate
    const late = new Promise((resolve) => {
      answerLate = resolve
    })
    // Gated by the GPU alone: b–c at once, c–d only after the full check has failed.
    world.gpu = (kind, pair) => (kind === 'full' ? matches(40, 1) : matches(['bc', 'cd'].includes(pair) ? 2 : 30))
    const answer = workers.matchDescriptorsGpu.getMockImplementation()
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (args.idA.startsWith('c@gate') && args.idB.startsWith('d@gate')) await late
      return answer(args)
    })
    const release = holdCheck()
    const from = useLog().entries.value.length
    const failed = () =>
      useLog()
        .entries.value.slice(from)
        .some((l) => l.level === 'error' && l.message.startsWith('GPU validate (full'))
    const running = run({}, { shouldCancel: failed })
    await settle()
    release()
    await settle()
    answerLate()
    await running
    expect(await reopened()).toEqual([])
  })

  it('counts a pair that bridge repair matches again once', async () => {
    // Every pair with d has too few matches, all but three of them real: skipped, then retried.
    reset({
      cpu: (_kind, pair) => (pair.endsWith('d') ? [...matches(3), ...matches(8, 1)] : matches(40, 1)),
    })
    const settings = { useGpu: false, subsetGate: false, filterStationary: true }
    await run(settings)
    const once = (await outcome()).closing
    expect(once).toMatch('9 stationary putatives dropped')
    await run({ ...settings, bridgeRounds: 1, bridgeMinComponent: 1 })
    expect(workers.matchDescriptors).toHaveBeenCalledTimes(6 + 6 + 3) // d's pairs again
    expect((await outcome()).closing).toBe(once)
  })

  it('a check that fails after the pair pass starts the run over, with the earlier results back', async () => {
    // Every pair is gated by a first run, then rescued: the full matcher's first use.
    const planted = { cpu: (kind) => matches(kind === 'gate' ? 2 : 40) }
    const rescue = { onlyNewPairs: true, subsetGateRescueDegree: 5 }
    reset(planted)
    await run({ useGpu: false })
    await run({ ...rescue, useGpu: false })
    const reference = await outcome()
    reset(planted)
    await run({ useGpu: false })
    world.gpu = () => matches(40, 1)
    const release = holdCheck()
    const running = run(rescue)
    await settle()
    release()
    await running
    expect(await outcome()).toEqual(reference)
  })

  it('a cancel during the redo keeps only matches made on the CPU', async () => {
    const reference = await cpuRun()
    world.gpu = () => matches(40, 1)
    let cancelled = false
    // The check's own pair takes its WASM answer without a call here: the second call
    // belongs to the redo.
    world.onCpu = (n) => {
      if (n === 3) cancelled = true
    }
    const release = holdCheck()
    const running = run({ subsetGate: false }, { shouldCancel: () => cancelled })
    await settle()
    release()
    await running
    const stored = (await outcome()).pairs.filter((p) => p.status === 'done')
    const right = reference.pairs[0].matches
    expect(cancelled).toBe(true)
    expect(stored.length).toBeGreaterThan(0)
    expect(stored.length).toBeLessThan(6)
    expect(stored.every((p) => String(p.matches) === String(right))).toBe(true)
    const listed = journals.at(-1)
    expect(listed.phase).toBe('pairs')
    expect(await reopened()).toEqual(stored.map((p) => p.pid))
  })

  it.each(['reload', 'cancel'])('a %s before the verdict leaves no unverified pair', async (how) => {
    const release = holdCheck()
    let cancelled = false
    const running = run({}, { shouldCancel: () => cancelled })
    await settle()
    if (how === 'cancel') {
      cancelled = true
      release()
      await running
    } else {
      // Any save writes the whole document: here an import beside the run.
      await useMatchesStore().importMatches([{ uuidA: 'y', uuidB: 'z', matches: [[0, 0]] }])
    }
    const journal = journals.at(-1)
    expect(journal).toMatchObject({ phase: 'pairs', done: [] })
    const saved = disk
    expect(await reopened()).toEqual(how === 'reload' ? ['y--z'] : [])
    if (how !== 'reload') return
    release()
    await running
    // The reopened project continues the run and matches every pair again.
    reset()
    disk = saved
    await useMatchesStore().restore({ projectId: 'gpu-check' })
    await run({}, { resume: journal })
    expect((await outcome()).totals).toMatchObject({ accepted: 6 })
  })
})
