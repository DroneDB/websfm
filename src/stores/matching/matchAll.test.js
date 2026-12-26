import { beforeEach, describe, it, expect, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useProjectsStore } from '../useProjectsStore.js'
import { useMatchesStore } from '../useMatchesStore.js'
import { useImagesStore } from '../useImagesStore.js'
import { usePosesStore } from '../usePosesStore.js'
import * as opfs from '../../utils/opfs.js'
import * as workers from '../../workers/computeClient.js'
import { useLog } from '../../composables/useLog.js'
import { keypointsFromObjects } from '../../core/features/keypoints.js'

// Whole runs with a GPU whose answers the test plants: the check of the first pair on the
// CPU runs beside the other pairs, and whatever it does not bear out is never kept.

const NAMES = ['a', 'b', 'c', 'd']
const KEYPOINTS = 320 // over 1.5 × the subset gate's sample, so the gate runs
const photo = (uuid) => ({ id: uuid, uuid, name: uuid, kpStatus: 'done', kpCount: KEYPOINTS, descDim: 128 })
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
  useLog().clear()
  const projects = useProjectsStore()
  projects.currentProjectId = 'gpu-check'
  projects.persistenceAvailable = true
  world = {
    images: NAMES.map(photo),
    cpu: truth,
    gpu: (kind, pair) => world.cpu(kind, pair),
    // Set by holdCheck(): the WASM half of the checks of `heldKinds` waits for it.
    checkHeld: null,
    heldKinds: ['gate', 'full'],
    checks: [], // the kind of each check, in order
    onCpu: () => {},
    cpuCalls: 0,
    inliers: (n) => n, // of n matches, those that verify
    ...planted,
  }
  // Detecting a photo again, as the images store does it: its results go, its scale is full.
  vi.spyOn(useImagesStore(), 'detectAll').mockImplementation(async ({ onlyIds, turn }) => {
    for (const im of world.images.filter((im) => onlyIds.includes(im.id))) {
      useMatchesStore().removeMatchesForImage(im.uuid, { quiet: true })
      im.detectScale = 1
      im.detectSettings = { turn }
    }
    world.detectedAgain = true
  })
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
    if (hooks?.onTiming) world.onCpu(++world.cpuCalls)
    else {
      world.checks.push(kind)
      if (world.heldKinds.includes(kind)) await world.checkHeld
    }
    return { matches: found, count: found.length }
  })
  vi.spyOn(workers, 'verifyPointPairs').mockImplementation(async (ptsA) => {
    const n = ptsA.length / 2
    const inlierCount = world.inliers(n)
    return {
      F: [
        [0, -0.3, 0.2],
        [0.4, 0, -1.1],
        [-0.25, 0.9, 0.05],
      ],
      inlierMask: new Float32Array(n).map((_, i) => (i < inlierCount ? 1 : 0)),
      inlierCount,
      hInlierCount: 0,
    }
  })
})

function holdCheck(kinds = world.heldKinds) {
  let release
  world.heldKinds = kinds
  world.checkHeld = new Promise((resolve) => {
    release = resolve
  })
  return release
}

const run = (settings = {}, { shouldCancel = () => false, onProgress = () => {}, resume } = {}) =>
  useMatchesStore().matchAll(world.images, { ...SETTINGS, ...settings }, onProgress, shouldCancel, { resume })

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

const logged = (pattern) =>
  useLog()
    .entries.value.map((l) => l.message)
    .filter((m) => pattern.test(m))
const byPair = (result) => [...result.pairs].sort((p, q) => (p.pid < q.pid ? -1 : 1))
const onGpu = () =>
  [...useMatchesStore().matchStore.values()].filter((e) => Object.values(e.backends ?? {}).includes('gpu'))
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
    // Matched as a new pair, each would pass the gate now: they are not new.
    world.cpu = () => matches(40)
    world.gpu = () => matches(40, 1)
    const release = holdCheck()
    const running = run(rescue)
    await settle()
    release()
    await running
    expect(await outcome()).toEqual(reference)
    expect(logged(/^Gate rescue —/)).toHaveLength(2)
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

  // b–c is gated by the GPU: at once, or only when the first full check has begun or before it.
  const gated = (kind, pair) => (kind === 'full' ? matches(40) : matches(pair === 'bc' ? 2 : 30))
  it.each([
    ['cancel', 'finished while the full check runs', true],
    ['cancel', 'finished before the full check began', false],
    ['timer save', 'finished while the full check runs', true],
    ['timer save', 'finished before the full check began', false],
  ])('a %s during the full check keeps no pair of the passed gate check that %s', async (how, _when, late) => {
    world.gpu = gated
    world.cpu = gated
    let answer
    const wait = new Promise((resolve) => {
      answer = resolve
    })
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      // Late: b–c is answered during the full check. Else: the pairs that pass the gate are.
      const first = args.idA.startsWith('b@gate') && args.idB.startsWith('c@gate')
      if (late ? first : !first && args.idA !== 'a@gate512' && args.idA.includes('@gate') && args.idA[0] !== 'a')
        await wait
      return gpu(args)
    })
    const release = holdCheck(['full'])
    let cancelled = false
    const running = run({}, { shouldCancel: () => cancelled })
    await settle()
    answer()
    await settle()
    expect(world.checks).toEqual(['gate', 'full'])
    const entry = useMatchesStore().getMatch('b', 'c')
    expect(entry).toMatchObject({ gated: true, status: 'running' })
    if (how === 'cancel') {
      cancelled = true
      release()
      await running
      expect(entry.status).toBe('error')
      expect(await reopened()).toEqual([])
      return
    }
    await useMatchesStore().importMatches([{ uuidA: 'y', uuidB: 'z', matches: [[0, 0]] }])
    const saved = disk
    release()
    await running
    expect(entry.status).toBe('done') // the check passed: finished, and counted once
    expect(useMatchesStore().matchRun).toMatchObject({ accepted: 5, gated: 1 })
    disk = saved
    expect(await reopened()).toEqual(['y--z'])
  })

  it('a check without a verdict makes only the pairs again that used its kind', async () => {
    // The first full check compares 16 matches with none. Three pairs are gated.
    const planted = {
      cpu: (kind, pair) => matches(kind === 'gate' ? (/[bc][cd]/.test(pair) ? 2 : 30) : pair === 'ac' ? 16 : 40),
    }
    const reference = await cpuRun(planted)
    // a–c is the first to pass the gate while a–b is checked there.
    world.gpu = (kind, pair) => (kind === 'full' && pair === 'ac' ? [] : planted.cpu(kind, pair))
    const release = holdCheck()
    const running = run()
    await settle()
    release()
    await running
    expect(world.checks.filter((k) => k === 'full').length).toBeGreaterThan(1)
    expect(await outcome()).toEqual(reference)
    const gates = workers.matchDescriptorsGpu.mock.calls.filter(([a]) => a.idA.includes('@gate'))
    const asked = (pair) => gates.filter(([a]) => `${a.idA[0]}${a.idB[0]}` === pair).length
    expect(['bc', 'bd', 'cd'].map(asked)).toEqual([1, 1, 1])
  })

  it('a check whose CPU half fails makes only the pairs again that used its kind', async () => {
    const wasm = workers.matchDescriptors.getMockImplementation()
    workers.matchDescriptors.mockImplementation(async (a, b, o, hooks) => {
      const found = await wasm(a, b, o, hooks)
      if (!hooks?.onTiming && world.checks.join() === 'gate,full') throw new Error('worker crashed')
      return found
    })
    world.cpu = (kind, pair) => matches(kind === 'gate' && /[bc][cd]/.test(pair) ? 2 : 40)
    await run()
    expect(workers.matchDescriptorsGpu.mock.calls.filter(([a]) => a.idA.startsWith('b@gate'))).toHaveLength(2)
    expect(useMatchesStore().matchRun).toMatchObject({ accepted: 2, gated: 3 }) // the check's own pair failed
    expect(logged(/pairs matched in/).at(-1)).toMatch('1 failed')
  })

  it('counts in progress and at a cancel only the pairs that are done', async () => {
    const release = holdCheck()
    const seen = []
    let cancelled = false
    const running = run({}, { shouldCancel: () => cancelled, onProgress: (k) => seen.push(k) })
    await settle()
    expect(seen.length).toBeGreaterThan(0)
    expect(Math.max(...seen)).toBe(0)
    cancelled = true
    release()
    await running
    expect((await outcome()).closing).toBe('Matching cancelled — 0/6 done')
  })

  it('a cancel in the rescue pass counts the pairs it did not reach as done', async () => {
    let cancelled = false
    world.cpu = (kind) => matches(kind === 'gate' ? 2 : 40)
    await run({ useGpu: false })
    await run(
      { onlyNewPairs: true, useGpu: false, subsetGateRescueDegree: 5 },
      {
        shouldCancel: () => cancelled,
        onProgress: (_k, _n, _l, _f, phase) => {
          if (phase === 'rescue') cancelled = true
        },
      },
    )
    expect((await outcome()).closing).toBe('Matching cancelled — 6/6 done')
  })

  it('checks the full matcher in the rescue pass when no pair needed it before', async () => {
    const planted = { cpu: (kind) => matches(kind === 'gate' ? 2 : 40) }
    // A larger sample passes; the first one gates every pair.
    planted.cpu = (kind) => (kind === 'full' ? matches(40) : matches(2 * 4 ** world.rescuing))
    planted.rescuing = 0
    const rescue = { subsetGateRescueDegree: 5 }
    const watch = {
      onProgress: (_k, _n, _l, _f, phase) => {
        if (phase === 'rescue') world.rescuing = 2
      },
    }
    reset(planted)
    await run({ ...rescue, useGpu: false }, watch)
    const reference = await outcome()
    expect(reference.totals).toMatchObject({ accepted: 6, gated: 0 })
    reset(planted)
    const release = holdCheck(['full'])
    const running = run(rescue, watch)
    await settle()
    release()
    await running
    expect(world.checks).toEqual(['gate', 'full'])
    expect(await outcome()).toEqual(reference)
  })

  // The photo d hangs on the block by three weak pairs (20 of 200 matches), kept from an
  // earlier run on the CPU. The next run finds `better` matches for them when bridge repair
  // matches them again, the first use of the full matcher there.
  async function hanging(better, gpu) {
    reset({
      cpu: (_kind, pair) => matches(pair.endsWith('d') ? 200 : 40),
      inliers: (n) => (n === 200 ? 20 : n),
    })
    await run({ useGpu: false, subsetGate: false })
    expect([...useMatchesStore().matchStore.values()].filter((e) => e.weak)).toHaveLength(3)
    world.cpu = (_kind, pair) => matches(pair.endsWith('d') ? better : 40)
    if (gpu) world.gpu = gpu
    const release = holdCheck()
    const running = run({
      onlyNewPairs: true,
      subsetGate: false,
      bridgeRounds: 1,
      bridgeMinComponent: 1,
      useGpu: !!gpu,
    })
    await settle() // every retry has its GPU answer, one of them its check to wait for
    release()
    await running
    return { ...(await outcome()), bridge: logged(/Bridge repair accepted/).at(-1) }
  }

  it('bridge repair compares a retry with the first outcome only after the check', async () => {
    const reference = await hanging(40)
    expect(reference.pairs.map((p) => p.inlierCount)).toEqual(Array(6).fill(40))
    expect(reference.bridge).toMatch('accepted 3/3')
    expect(await hanging(40, (_kind, pair) => world.cpu(_kind, pair))).toEqual(reference)
    expect(world.checks).toEqual(['full'])
  })

  it('a check that fails in bridge repair puts the earlier results back', async () => {
    const reference = await hanging(8)
    expect(reference.pairs.map((p) => p.inlierCount)).toEqual([40, 40, 20, 40, 20, 20])
    expect(await hanging(8, () => matches(40, 1))).toEqual(reference)
  })

  it('a check that fails on a pair bridge repair added leaves that pair out of the redo', async () => {
    const planted = {
      cpu: (_kind, pair) => matches(pair === 'cd' ? 3 : pair.endsWith('d') ? 20 : 40),
    }
    const chain = async (gpu, { resume, saved } = {}) => {
      reset(planted)
      usePosesStore().poses = NAMES.map((imageId, x) => ({ imageId, x, y: 0, enabled: true }))
      const settings = {
        strategy: 'sequential',
        sequentialOverlap: 1,
        sequentialRevisits: false,
        bridgeMinComponent: 1,
      }
      if (resume) {
        disk = saved
        await useMatchesStore().restore({ projectId: 'gpu-check' })
      } else await run({ ...settings, useGpu: false })
      if (gpu) world.gpu = gpu
      await run({ ...settings, onlyNewPairs: true, bridgeRounds: 1, useGpu: !!gpu }, { resume })
      const { pairs, ...rest } = await outcome()
      const bridge = logged(/^Bridge repair accepted|\. Bridge repair/).slice(-2)
      return { ...rest, bridge, pairs: pairs.map(({ pid, inlierCount, matches: m }) => ({ pid, inlierCount, m })) }
    }
    const reference = await chain()
    expect(reference.bridge[0]).toMatch('2 not tried before')
    expect(reference.totals.nPairs).toBe(5)
    expect(await chain(() => matches(40, 1))).toEqual(reference)
    // A run stopped in bridge repair lists the pairs it added; continued with a GPU that
    // fails, it takes them back too.
    expect(await chain((kind, pair) => planted.cpu(kind, pair))).toEqual(reference)
    const resume = journals.at(-1)
    expect(resume.phase).toBe('post')
    expect([...resume.gpu].sort()).toEqual([2, 'a--d', 'b--d'])
    expect(await chain(() => matches(40, 1), { resume, saved: disk })).toEqual(reference)
  })

  it('counts a pair from outside the run that bridge repair matches again once', async () => {
    const cpu = (_kind, pair) => matches(pair.endsWith('d') ? 8 : 40)
    reset({ cpu })
    await run({ useGpu: false, subsetGate: false })
    await run({ useGpu: false, subsetGate: false, onlyIds: ['a'], bridgeRounds: 1, bridgeMinComponent: 1 })
    // a's three pairs, then b–d and c–d.
    expect((await outcome()).totals).toMatchObject({ nPairs: 5, accepted: 2, skipped: 3, rejected: 0 })
  })

  it.each([
    ['fails on the check itself', true],
    ['is lost on the pairs beside it', false],
  ])('a GPU that %s while a check is pending gives the matches of the CPU', async (_how, onCheck) => {
    const reference = await cpuRun()
    const gpu = workers.matchDescriptorsGpu.getMockImplementation()
    let fulls = 0
    workers.matchDescriptorsGpu.mockImplementation(async (args) => {
      if (args.idA.includes('@gate')) return gpu(args)
      const own = fulls++ === 0
      if (own !== onCheck) return gpu(args)
      if (own) await settle() // the others have used their answers by then
      throw new Error('device lost')
    })
    const release = holdCheck(['full'])
    const running = run()
    await settle()
    await settle()
    release()
    await running
    expect(await outcome()).toEqual(reference)
    expect(useMatchesStore().matchRun.backend.disabledReason).toMatch(onCheck ? /first full match/ : /in a row/)
  })

  // d is apart until its photo is detected again (at full size, or turned): SIFT photos at
  // half size, or photos of a learned detector.
  const LATER = {
    gap: {
      photo: { detectScale: 0.5 },
      settings: { bridgeRounds: 1, bridgeMinComponent: 1, bridgeWeakInliers: 0 },
      record: 'gapRedetect',
    },
    turn: {
      photo: { detector: 'superpoint' },
      settings: { bridgeRounds: 1, bridgeMinComponent: 1, bridgeWeakInliers: 0, turnRounds: 1 },
      record: 'turnSearch',
    },
  }
  const later = (pass, planted) => {
    reset(planted)
    for (const im of world.images) Object.assign(im, LATER[pass].photo)
    vi.spyOn(useImagesStore(), 'whenComputeReady').mockResolvedValue()
    vi.spyOn(workers, 'turnProbeFeatures').mockResolvedValue({})
    vi.spyOn(workers, 'turnProbeMatch').mockResolvedValue({ inliers: 100, rotationDeg: 180 })
  }
  const untimed = ({ totals, ...rest }) => {
    const { gapRedetect, turnSearch, ...others } = totals
    for (const r of [gapRedetect, turnSearch]) if (r) delete r.seconds
    return { ...rest, totals: { ...others, gapRedetect, turnSearch } }
  }

  it.each(['gap', 'turn'])('the %s pass uses the verdicts of the pair pass', async (pass) => {
    const planted = {
      cpu: (kind, pair) => matches(kind === 'full' && pair.endsWith('d') && !world.detectedAgain ? 8 : 40),
    }
    later(pass, planted)
    await run({ ...LATER[pass].settings, useGpu: false })
    const reference = untimed(await outcome())
    expect(reference.totals[LATER[pass].record]).toBeTruthy()
    expect(reference.pairs.map((p) => p.inlierCount)).toEqual(Array(6).fill(40))
    later(pass, planted)
    await run(LATER[pass].settings)
    expect(world.detectedAgain).toBe(true)
    expect(world.checks).toEqual(['gate', 'full'])
    expect(untimed(await outcome())).toEqual(reference)
    expect(workers.matchGpuEnd).toHaveBeenCalledTimes(2) // photos have new descriptors: a new cache
  })

  it.each(['gap', 'turn'])('a check that fails in the %s pass starts the whole run over', async (pass) => {
    // No verdict before that pass: 16 matches on the CPU, none on the GPU.
    const planted = {
      cpu: (kind, pair) => matches(kind === 'gate' ? 30 : !pair.endsWith('d') ? 16 : world.detectedAgain ? 40 : 8),
    }
    later(pass, planted)
    await run({ ...LATER[pass].settings, useGpu: false })
    const reference = await outcome()
    later(pass, planted)
    // The GPU gates b–c, which the gate's own check does not see.
    world.gpu = (kind, pair) =>
      kind === 'gate' ? matches(pair === 'bc' ? 2 : 30) : world.detectedAgain ? matches(40, 1) : []
    await run(LATER[pass].settings)
    expect(world.detectedAgain).toBe(true)
    expect(byPair(await outcome())).toEqual(byPair(reference))
    expect(onGpu()).toEqual([])
    expect(useMatchesStore().matchRun).toMatchObject({ nPairs: 6, accepted: 6, backend: { backend: 'gpu→wasm' } })
    expect((await reopened()).length).toBe(6)
  })

  it('results from before a photo was detected again do not come back when a check fails after it', async () => {
    const cpu = (_kind, pair) => matches(!pair.endsWith('d') ? 16 : world.detectedAgain ? 40 : 8)
    later('gap', { cpu })
    const settings = { ...LATER.gap.settings, subsetGate: false }
    await run({ ...settings, bridgeRounds: 0, useGpu: false })
    world.gpu = () => (world.detectedAgain ? matches(40, 1) : [])
    await run({ ...settings, onlyNewPairs: true })
    expect(world.detectedAgain).toBe(true)
    expect(useMatchesStore().matchRun).toMatchObject({ nPairs: 6, accepted: 6 })
    expect(onGpu()).toEqual([])
    // d's pairs are new ones in the redo: they join without bridge repair.
    expect(logged(/^Bridge repair accepted/)).toHaveLength(1)
  })

  it('a cancel right after a failure in the gap pass leaves nothing of the GPU', async () => {
    later('gap')
    world.cpu = (kind, pair) => matches(kind === 'gate' ? 30 : !pair.endsWith('d') ? 16 : world.detectedAgain ? 40 : 8)
    world.gpu = (kind) => (kind === 'gate' ? matches(30) : world.detectedAgain ? matches(40, 1) : [])
    const failed = () => logged(/^GPU validate \(full.*FAIL; (?!.*inconclusive)/).length > 0
    await run(LATER.gap.settings, { shouldCancel: failed })
    expect(world.detectedAgain).toBe(true)
    expect(useMatchesStore().matchRun).toBe(null)
    expect(await reopened()).toEqual([])
  })

  it('a continued run whose check fails also makes the kept pairs of the GPU again', async () => {
    const reference = await cpuRun()
    // The stopped run: its checks passed, but the GPU was wrong on b–c.
    world.gpu = (kind, pair) =>
      matches(40, kind === 'full' && pair === 'bc' ? 1 : 0).slice(0, kind === 'gate' ? 30 : 40)
    await run()
    const saved = disk
    const wrong = useMatchesStore().getMatch('b', 'c')
    expect(wrong.backends.full).toBe('gpu')
    const last = journals.findLast((j) => j.phase === 'pairs')
    const post = journals.findLast((j) => j.phase === 'post')
    expect(last.gpu).toEqual(last.done)
    expect(post.gpu).toEqual([0, 1, 2, 3, 4, 5])
    const stopped = { ...last, done: [0, 1, 3, 4, 5], gpu: [1, 3, 4, 5] } // a–d is left; a–b was on the CPU
    const resumed = async (journal, gpu) => {
      reset()
      disk = saved
      await useMatchesStore().restore({ projectId: 'gpu-check' })
      if (gpu) world.gpu = gpu
      await run({}, { resume: journal })
      return outcome()
    }
    const of = (result, pid) => result.pairs.find((p) => p.pid === pid)
    // A check that passes keeps them.
    expect(of(await resumed(stopped), 'b--c').matches).toEqual([...matches(40, 1)].flatMap((m) => [m.ia, m.ib]))
    const redone = await resumed(stopped, () => matches(40, 1))
    expect(redone.pairs.map((p) => p.matches)).toEqual(reference.pairs.map((p) => p.matches))
    expect(redone.totals).toEqual(reference.totals)
    // Kept: the pair the stopped run matched on the CPU.
    expect(workers.verifyPointPairs).toHaveBeenCalled()
    expect(useMatchesStore().getMatch('a', 'b').backends).toBeUndefined()
    const { gpu: _gpu, ...older } = stopped
    journals = []
    expect((await resumed(older, () => matches(40, 1))).totals).toEqual(reference.totals)
    expect(useMatchesStore().getMatch('a', 'b').backends).toEqual({ gate: 'wasm', full: 'wasm' })
    expect(journals[0].gpu).toEqual(older.done)
  })
})
