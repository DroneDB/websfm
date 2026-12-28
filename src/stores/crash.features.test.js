// A detection or a matching run that ends without a word at any moment, as the tab dies or the
// storage is full: the project is opened again from what is there, the stopped run is continued
// as the user is asked to, and the project must then hold what an unbroken run leaves. The
// storage is in memory, and detector and matcher are fakes that answer by the photos.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as opfs from '../utils/opfs.js'
import { featureStem, newFeaturesId } from '../core/features/featureFiles.js'
import { asKeypoints } from '../core/features/keypoints.js'
import * as workers from '../workers/computeClient.js'
import { forgetRuns } from '../utils/opfs/runs.js'
import {
  discardAllPersistenceFailures,
  flushPersistence,
  persistenceFailures,
  retryPersistence,
} from '../utils/persistence.js'
import { photoUrl } from '../utils/photoSource.js'
import { atEveryRefusedWrite, statesDuring } from './testCrash.js'
import { memoryDirectory, storageNavigator, treeOf } from './testOpfs.js'
import { useImagesStore } from './useImagesStore.js'
import { useMatchesStore } from './useMatchesStore.js'
import { useModelsStore } from './useModelsStore.js'
import { usePosesStore } from './usePosesStore.js'
import { useProjectsStore } from './useProjectsStore.js'

vi.mock('../core/features/featureFiles.js', async (importOriginal) => {
  const real = await importOriginal()
  return { ...real, newFeaturesId: vi.fn(real.newFeaturesId) }
})
vi.mock('../workers/computeClient.js', async (importOriginal) => ({ ...(await importOriginal()), POOL_SIZE: 4 }))

const PROJECT = 'p1'
const DIM = 128
const F = [
  [0, -0.3, 0.2],
  [0.4, 0, -1.1],
  [-0.25, 0.9, 0.05],
]
const PHOTOS = [...'abcdefgh']
const DIAG = Object.fromEntries(
  ['detectWidth', 'natW', 'detectHeight', 'natH', 'rawFound', 'capped', 'suppressed', 'maskedPreCap', 'maskedDropped']
    .concat(['kept', 'respP50', 'respP95', 'minResponse', 'scoreP50', 'scoreP95'])
    .map((k) => [k, 0]),
)
// Matches found in a pair: `a` to `d` hold together and `e`, `f` stand apart, until the photos
// of a pair across are detected again: both at full size, or the one that is turned.
let turning
const base = (a, b) => ((a.again && b.again) || (turning && (a.again || b.again)) ? 150 : a.apart === b.apart ? 120 : 3)

// What the matcher finds: `more` in a run that matches the pairs again, and nothing in those
// that `fails` names, whose worker is lost.
let more, fails
const found = (a, b) => base(a, b) + (more && base(a, b) > 3 ? more : 0)

// The features of a photo: its place in its descriptors, and whether it was detected again in
// these and in its keypoints, as many as before (as where a photo has more than are kept).
const featuresOf = (place, again) => {
  const n = 160
  const data = Float32Array.from(
    { length: 6 * n },
    (_, i) => [((i / 6) % 20) * 50, Math.floor(i / 120) * 50, 0, 0, 1 + again, 0][i % 6],
  )
  return { keypoints: { data, rgb: null }, descriptors: new Uint8Array(DIM * n).fill(2 * place + again), ms: 1 }
}
const photoOf = (desc) => ({ again: desc[0] % 2 === 1, apart: desc[0] >> 1 >= 4 })

const photos = () =>
  PHOTOS.map((uuid) => ({
    ...{ id: `id-${uuid}`, uuid, name: `${uuid}.jpg`, url: photoUrl(original(uuid)), kpStatus: null },
    meta: { width: 1000, height: 1000 },
    ...('gh'.includes(uuid) ? { apart: true } : {}),
  }))

// The first detection of a photo gives its features, any later one (at full size, or turned)
// those that match across.
const original = (uuid) => new File(['pixels'], uuid)
beforeEach(() => {
  more = 0
  fails = () => false
  vi.spyOn(opfs, 'loadImageBlob').mockImplementation(async (_p, uuid) => original(uuid))
  vi.spyOn(workers, 'detectKeypoints').mockImplementation(async (photo, { detector, maxDim, turn }) => ({
    ...featuresOf(PHOTOS.indexOf(photo.name), maxDim > 400 || turn > 0),
    detector,
    descDim: DIM,
    diag: { ...DIAG, scale: maxDim > 400 ? 1 : 0.4 },
  }))
  vi.spyOn(workers, 'matchDescriptors').mockImplementation(async (dA, dB) => {
    if (fails(PHOTOS[dA[0] >> 1] + PHOTOS[dB[0] >> 1])) throw new Error('worker lost')
    const n = found(photoOf(dA), photoOf(dB))
    return { matches: Array.from({ length: n }, (_, i) => ({ ia: i, ib: i, dist: 1 })), count: n }
  })
  vi.spyOn(workers, 'verifyPointPairs').mockImplementation(async (ptsA) => {
    const n = ptsA.length / 2
    return { F, inlierCount: n, hInlierCount: 0, inlierMask: new Float32Array(n).fill(1) }
  })
  // `e` is turned upside down, `f` lies on its side: two detections, each with its settings.
  vi.spyOn(workers, 'turnProbeFeatures').mockImplementation(async (photo) => photo.name)
  vi.spyOn(workers, 'turnProbeMatch').mockImplementation(async (_main, piece) => ({
    inliers: 60,
    rotationDeg: piece === 'e' ? 180 : 90,
  }))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(newFeaturesId).mockReset()
  discardAllPersistenceFailures()
  vi.unstubAllGlobals()
})

// The project of `root` in a new tab, which knows nothing of the one before it.
async function open(root) {
  forgetRuns()
  vi.stubGlobal('navigator', storageNavigator(root))
  const pinia = createPinia()
  setActivePinia(pinia)
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.projects = [{ id: PROJECT, name: 'test', sceneType: 'object' }]
  projects.currentProjectId = PROJECT
  vi.spyOn(useModelsStore(), 'ensureReady').mockResolvedValue(true)
  // Where the photos were taken: bridge repair tries the near ones that the list left out.
  usePosesStore().poses = PHOTOS.map((uuid, x) => ({ id: uuid, imageId: `id-${uuid}`, x, y: 0, z: 0 }))
  const images = useImagesStore()
  const saved = await opfs.readProject(PROJECT)
  if (saved) await images.restoreImages(saved.images, PROJECT)
  await useMatchesStore().restore({ projectId: PROJECT })
  return { pinia, images, matches: useMatchesStore() }
}

const MATCH = { strategy: 'exhaustive', subsetGate: false, _journalMs: 0 }
const match = ({ images, matches }, settings, resume = null) =>
  matches.matchAll(
    images.images.filter((im) => im.enabled !== false),
    { ...MATCH, ...settings },
    null,
    () => false,
    { resume },
  )

// What the project holds: each photo's features, and each pair with its matches, in order.
// The keypoints and the descriptors of a photo are always from one detection, and a pair has
// the matches of the features that are there.
async function contents({ images, matches }) {
  const photos = []
  const features = new Map()
  for (const im of images.images) {
    const kps = await images.readKeypoints(im)
    const desc = im.descriptors ?? (kps && (await opfs.loadDescriptors(PROJECT, featureStem(im))))
    const again = kps ? kps.data[4] - 1 : null
    if (kps) expect([im.kpCount, desc.length / DIM, desc[0] % 2]).toEqual([kps.length, kps.length, again])
    if (kps) features.set(im.uuid, photoOf(desc))
    photos.push([im.uuid, im.kpStatus, again, im.detectSettings?.turn])
  }
  const pairs = []
  for (const [pid, e] of matches.matchStore) {
    const n = (await matches.readPairMatches(pid)).length / 2
    const [a, b] = pid.split('--').map((uuid) => features.get(uuid))
    // (a pair not matched again yet has the ones of before)
    if (n) expect([pid, n]).toEqual([pid, n === base(a, b) ? n : found(a, b)])
    pairs.push([pid, e.status, e.inlierCount, n])
  }
  return { photos, pairs }
}
// The counts of the last run, and those of the pairs that a project holds.
const counts = ({ matches: { matchRun: r } }) => [r.nPairs, r.accepted, r.rejected + r.skipped, r.inliers]
const countsOf = ({ pairs }, outside = []) => {
  const ofRun = pairs.filter(([pid]) => !outside.includes(pid))
  const good = ofRun.filter(([, , n]) => n > 0)
  const none = ofRun.filter(([, status, n]) => status === 'done' && !n)
  return [ofRun.length, good.length, none.length, good.reduce((sum, [, , n]) => sum + n, 0)]
}
// The project of `root` in a new tab, with its stopped runs discarded.
async function discarded(root) {
  await open(root)
  for (const { stage } of await opfs.loadRunJournals(PROJECT)) await opfs.deleteRunJournal(PROJECT, stage)
  return contents(await open(root))
}

// Some of the states of a run that goes on after change `i` (all of them would take minutes).
const dyingAgain = (i, states) => (i % 11 ? [] : [...states.entries()].filter(([k]) => k % 7 === (i / 11) % 7))

const OLDER = { strategy: 'sequential', sequentialOverlap: 1, sequentialLoopClosure: 0, sequentialRevisits: false }
it.each([
  ['at full size', { detector: 'sift', maxDim: 400 }, 0, {}],
  ['turned', { detector: 'aliked', maxDim: 400 }, 180, {}],
  // Some of the run's pairs are there from before, with one of other photos behind them, and
  // bridge repair adds pairs to the run's.
  ['at full size, over older pairs', { detector: 'sift', maxDim: 400 }, 0, OLDER],
  ['not at all, over older pairs', { detector: 'sift', maxDim: 400 }, 0, { ...OLDER, gapRedetect: false }],
])(
  'goes on from any moment of a matching run, its photos detected again %s',
  async (_name, detect, turn, settings) => {
    const older = !!settings.strategy
    turning = turn > 0
    const root = memoryDirectory()
    const whole = await open(root)
    whole.images.images = older ? photos() : photos().filter((im) => !im.apart)
    await whole.images.detectAll(detect)
    if (older) {
      const list = Array.from({ length: 120 }, (_, i) => [i, i])
      const pair = (uuidA, uuidB) => ({ uuidA, uuidB, matches: list, F })
      // (b–d is none of the run's pairs, and stays)
      await whole.matches.importMatches([pair('a', 'b'), pair('g', 'h'), pair('b', 'd')])
      expect([...whole.matches.matchStore.keys()]).toEqual(['a--b', 'g--h', 'b--d'])
    }
    for (const img of whole.images.images) if (img.apart) img.enabled = false
    await whole.images.save()
    const before = await contents(whole)
    const snapshots = await statesDuring(root, () => match(whole, settings))
    const expected = await contents(whole)
    expect(counts(whole)).toEqual(countsOf(expected, older ? ['g--h', 'b--d'] : []))
    expect(expected.photos.find(([uuid]) => uuid === 'e').at(-1)).toBe(turn)
    if (older) expect(expected.pairs.map(([pid]) => pid).indexOf('g--h')).toBeLessThan(expected.pairs.length - 1)
    else expect(expected.pairs.find(([pid]) => pid === 'a--e')[2]).toBe(150)
    if (settings.gapRedetect !== false) expect(expected.pairs.find(([pid]) => pid === 'e--f')[2]).toBe(150)
    expect(expected).not.toEqual(before)
    expect(snapshots.length).toBeGreaterThan(30)

    const phases = new Set()
    for (const [i, left] of snapshots.entries()) {
      const other = left.copy()
      const next = await open(left)
      const journals = await opfs.loadRunJournals(PROJECT)
      const at = `change ${i + 1} of ${snapshots.length}, journal ${journals[0]?.phase ?? 'none'}`
      // Before its journal is there the run has not begun: all is as it was.
      if (!journals.length && !phases.size) {
        expect(await contents(next), at).toEqual(before)
        continue
      }
      // One stopped run is offered, whatever it was doing.
      expect(
        journals.map((j) => j.stage).filter((s) => s !== 'match'),
        at,
      ).toEqual([])
      for (const { phase } of journals) phases.add(phase)
      const goOn = async (tab) => {
        for (const journal of await opfs.loadRunJournals(PROJECT)) await match(tab, settings, journal)
      }
      const second = await statesDuring(left, () => goOn(next))
      expect(await contents(next), at).toEqual(expected)
      if (journals.length) expect(counts(next), at).toEqual(counts(whole))
      expect(await opfs.loadRunJournals(PROJECT), at).toEqual([])
      expect(await contents(await open(left)), at).toEqual(expected)
      // The tab dies again while the run goes on.
      for (const [k, twice] of dyingAgain(i, second)) {
        const tab = await open(twice)
        await goOn(tab)
        expect(await contents(tab), `${at}, then change ${k + 1} of ${second.length}`).toEqual(expected)
      }
      // Discarded instead, it leaves a project that fits together.
      const kept = await discarded(other)
      expect(
        kept.photos.map(([, status]) => status),
        at,
      ).not.toContain('error')
    }
  },
  60_000,
)

it('holds features and matches that fit at any moment of an import of features', async () => {
  const { root, project } = await prepared('detect')
  const entries = PHOTOS.slice(0, 6).map((uuid, place) => {
    const { keypoints, descriptors } = featuresOf(place, true)
    return { uuid, keypoints: asKeypoints(keypoints), descriptors }
  })
  const states = await statesDuring(root, () => project.images.importFeatures(entries))
  for (const left of states) await contents(await open(left))
  expect((await contents(project)).pairs).toEqual([])
  expect((await contents(await open(root))).photos.map((p) => p[2])).toEqual([1, 1, 1, 1, 1, 1])
})

// ── The storage is full ──

const DETECT = { detector: 'sift', maxDim: 400, _journalMs: 0 }
// Each step: what the project holds before it, and the step, continued with `resume`.
const STEPS = {
  detect: {
    prepare: async (project) => match(project),
    run: ({ images }, resume = null) =>
      images.detectAll({ ...DETECT, maxDim: 800, overwrite: true }, null, null, null, { resume }),
  },
  match: { prepare: async () => {}, run: (project, resume = null) => match(project, {}, resume) },
}
async function prepared(stage) {
  turning = false
  const root = memoryDirectory()
  const project = await open(root)
  project.images.images = photos().filter((im) => !im.apart)
  await project.images.detectAll(DETECT)
  await STEPS[stage].prepare(project)
  await flushPersistence()
  return { root, project, before: await contents(project) }
}
// The project of `root` in a new tab, its stopped runs continued.
async function continued(root, stage) {
  const project = await open(root)
  const journals = await opfs.loadRunJournals(PROJECT)
  for (const journal of journals) await STEPS[stage].run(project, journal)
  return { journals: journals.length, holds: await contents(project), project }
}

it('goes on from any moment of a detection that replaces the features of matched photos', async () => {
  const { root, project, before } = await prepared('detect')
  const states = await statesDuring(root, () => STEPS.detect.run(project))
  const expected = await contents(project)
  expect(expected.photos.map((p) => p[2])).toEqual([1, 1, 1, 1, 1, 1])
  let begun = false
  for (const [i, left] of states.entries()) {
    const other = left.copy()
    let result
    const second = await statesDuring(left, async () => (result = await continued(left, 'detect')))
    const { journals, holds } = result
    for (const [k, twice] of dyingAgain(i, second))
      if (journals) expect((await continued(twice, 'detect')).holds, `${i + 1}, then ${k + 1}`).toEqual(expected)
    vi.stubGlobal('navigator', storageNavigator(left))
    begun ||= journals > 0
    expect(holds, `change ${i + 1} of ${states.length}`).toEqual(begun ? expected : before)
    expect(await contents(await open(left))).toEqual(holds)
    expect(await opfs.loadRunJournals(PROJECT)).toEqual([])
    // No file is left of a detection that is not the photo's.
    await flushPersistence()
    const files = Object.keys(await treeOf(left)).filter((path) => /\/(keypoints|descriptors)\//.test(path))
    expect(files).toHaveLength(2 * 6)
    const kept = await discarded(other)
    expect(kept.photos.map(([, status]) => status)).toEqual(PHOTOS.slice(0, 6).map(() => 'done'))
  }
})

// ── Every pair matched again ──

const AGAIN = { onlyNewPairs: false, gapRedetect: false, turnSearch: false }
const inliers = ({ pairs }) => Object.fromEntries(pairs.map(([pid, , n]) => [pid, n]))

it.each([
  ['', () => false],
  // (the first one, which the first save would list)
  [', one pair of which fails', (pair) => pair === 'ab' || pair === 'ba'],
])('goes on from any moment of a run over matched pairs%s, and loses no pair', async (_name, failing) => {
  const { root, project, before } = await prepared('detect')
  more = 10
  fails = failing
  const states = await statesDuring(root, () => match(project, AGAIN))
  const expected = await contents(project)
  const [old, now] = [inliers(before), inliers(expected)]
  for (const [pid, n] of Object.entries(old))
    expect([pid, now[pid]]).toEqual([pid, n && !failing(pid.replace('--', '')) ? n + 10 : n])
  const whole = counts(project)
  const listed = PHOTOS.slice(0, 6).flatMap((a, i) => PHOTOS.slice(i + 1, 6).map((b) => `${a}--${b}`))
  let begun = false
  for (const [i, left] of states.entries()) {
    const at = `change ${i + 1} of ${states.length}`
    // Discarded, each pair has the matches of before or the new ones.
    const kept = inliers(await discarded(left.copy()))
    for (const [pid, n] of Object.entries(old)) expect([n, now[pid]], `${at}, ${pid}`).toContain(kept[pid])
    const tab = await open(left)
    const [journal] = await opfs.loadRunJournals(PROJECT)
    begun ||= !!journal
    if (!journal) {
      expect(kept, at).toEqual(begun ? now : old)
      continue
    }
    // What the journal lists has its new outcome on disk, and what failed is not in it.
    for (const k of journal.done) expect(kept[listed[k]], at).toBe(now[listed[k]])
    for (const k of journal.done) expect(failing(listed[k].replace('--', '')), at).toBe(false)
    const second = await statesDuring(left, () => match(tab, AGAIN, journal))
    expect(await contents(tab), at).toEqual(expected)
    expect(counts(tab), at).toEqual(whole)
    for (const [k, twice] of dyingAgain(i, second)) {
      const third = await open(twice)
      for (const j of await opfs.loadRunJournals(PROJECT)) await match(third, AGAIN, j)
      expect(await contents(third), `${at}, then ${k + 1}`).toEqual(expected)
    }
    vi.stubGlobal('navigator', storageNavigator(left))
    expect(await opfs.loadRunJournals(PROJECT), at).toEqual([])
  }
  expect(begun).toBe(true)
})

it('a run over matched pairs that fails on every one changes nothing, and is no finished step', async () => {
  const { root, project, before } = await prepared('detect')
  const summary = project.matches.matchRun
  fails = () => true
  // (with the passes that detect photos again to come, which it does not reach)
  await match(project, { onlyNewPairs: false })
  const holds = await contents(project)
  expect([holds.photos, inliers(holds)]).toEqual([before.photos, inliers(before)])
  expect(project.matches.matchRun).toBe(summary)
  expect(await opfs.loadRunJournals(PROJECT)).toEqual([])
  expect(await contents(await open(root))).toEqual(holds)
})

it('a pair that fails after its photo was detected again does not keep the matches of the old keypoints', async () => {
  const { root, project } = await prepared('match')
  let again = false
  const detect = workers.detectKeypoints.getMockImplementation()
  workers.detectKeypoints.mockImplementation((...args) => ((again = true), detect(...args)))
  fails = (pair) => again && pair === 'ab'
  await match(project)
  const [pair] = (await contents(project)).pairs.filter(([pid]) => pid === 'a--b')
  expect([again, pair]).toEqual([true, ['a--b', 'error', 0, 0]])
  // The run counts what is there, not what its first pass had found.
  expect(counts(project)).toEqual(countsOf(await contents(project)))
  expect((await contents(await open(root))).pairs.map(([pid]) => pid)).not.toContain('a--b')
})

it('counts a pair outside the list of a run once it is matched again with its photo', async () => {
  const root = memoryDirectory()
  const project = await open(root)
  project.images.images = photos().filter((im) => !im.apart)
  await project.images.detectAll({ detector: 'sift', maxDim: 400 })
  const list = (n) => Array.from({ length: n }, (_, i) => [i, i])
  // From before: b–d, which stays as it is, and pairs across without a result. Bridge repair of
  // the run tries the best of these, a–f, and that of the photos detected again another one.
  const across = ['ae', 'be', 'bf', 'ce', 'cf', 'df', 'af']
  await project.matches.importMatches([
    { uuidA: 'b', uuidB: 'd', matches: list(120), F },
    ...across.map(([uuidA, uuidB]) => ({
      ...{ uuidA, uuidB, matches: list(3), inlierCount: 0, rawCount: uuidA + uuidB === 'af' ? 40 : 3 },
    })),
  ])
  fails = (pair) => pair === 'cd'
  await match(project, { ...OLDER, bridgePerComponent: 1 })
  const { pairs } = await contents(project)
  expect(counts(project)).toEqual(countsOf({ pairs }, ['b--d']))
})

it('a pair that failed and keeps its earlier matches is not counted after photos were detected again', async () => {
  const { root, project } = await prepared('match')
  await match(project, { gapRedetect: false })
  more = 10
  fails = (pair) => pair === 'bc'
  const states = await statesDuring(root, () => match(project, { onlyNewPairs: false }))
  const holds = await contents(project)
  expect(holds.pairs.find(([pid]) => pid === 'b--c')).toEqual(['b--c', 'done', 120, 120])
  const [pairs, ...others] = countsOf(holds, ['b--c'])
  const counted = [pairs + 1, ...others]
  expect(counts(project)).toEqual(counted)
  let continuedOnes = 0
  for (const left of states) {
    const tab = await open(left)
    const [journal] = await opfs.loadRunJournals(PROJECT)
    if (journal?.phase !== 'again') continue
    continuedOnes++
    // Every third is one of an earlier build, which did not list what is not counted.
    const older = continuedOnes % 3 === 0
    if (older) delete journal.uncounted
    await match(tab, { onlyNewPairs: false }, journal)
    expect(counts(tab)).toEqual(older ? counts({ matches: { matchRun: journal.record } }) : counted)
  }
  expect(continuedOnes).toBeGreaterThan(5)
})

it.each([
  ['at full size', { detector: 'sift', maxDim: 400 }],
  ['turned', { detector: 'aliked', maxDim: 400 }],
])('a run that can match no pair of the photos detected again %s is not finished, and goes on', async (_n, detect) => {
  turning = detect.detector !== 'sift'
  const root = memoryDirectory()
  const project = await open(root)
  project.images.images = photos().filter((im) => !im.apart)
  await project.images.detectAll(detect)
  await flushPersistence()
  const whole = await open(root.copy())
  await match(whole)
  const expected = await contents(whole)

  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(project.pinia)
  const earlier = (project.matches.matchRun = { nPairs: 1 })
  const detectNow = workers.detectKeypoints.getMockImplementation()
  let again = false
  workers.detectKeypoints.mockImplementation((...args) => ((again = true), detectNow(...args)))
  // Cancelled at first, as it detects photos again: the run is not finished then either.
  await project.matches.matchAll(project.images.images, MATCH, null, () => again)
  expect([again, project.matches.matchRun === earlier]).toEqual([true, true])
  again = false
  fails = () => again
  // (every photo is there, so that nothing but the matching is left to do)
  const [stopped] = await opfs.loadRunJournals(PROJECT)
  expect(await match(project, {}, stopped)).toEqual({ unfinished: true })
  // What a workflow looks at to go on, and what the user is asked to continue.
  expect(again).toBe(true)
  expect(project.matches.matchRun).toBe(earlier)
  expect((await opfs.loadRunJournals(PROJECT)).map((j) => j.phase)).toEqual(['again'])

  // It fails once more, and then does not.
  for (const [fail, left] of [
    [true, 1],
    [false, 0],
  ]) {
    fails = () => fail
    const next = await open(root)
    const [journal] = await opfs.loadRunJournals(PROJECT)
    await match(next, {}, journal)
    expect(await opfs.loadRunJournals(PROJECT)).toHaveLength(left)
    if (left) expect(next.matches.matchRun).toBeNull()
    else expect([await contents(next), counts(next)]).toEqual([expected, counts(whole)])
  }
})

it('a run over matched pairs that is cancelled goes on with the pairs that it did not match', async () => {
  const { root, project, before } = await prepared('detect')
  more = 10
  const whole = await open(root.copy())
  await match(whole, AGAIN)
  const expected = await contents(whole)
  const counted = counts(whole)

  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(project.pinia)
  const earlierCalls = workers.matchDescriptors.mock.calls.length
  // Between two checkpoints: with the usual interval there is none before the Cancel.
  let calls = 0
  const usual = { ...AGAIN, _journalMs: undefined }
  await project.matches.matchAll(project.images.images, { ...MATCH, ...usual }, null, () => ++calls > 12)
  const [old, now, kept] = [before, expected, await contents(project)].map(inliers)
  const matched = workers.matchDescriptors.mock.calls.length - earlierCalls
  const done = Object.keys(old).filter((pid) => now[pid] !== old[pid] && kept[pid] === now[pid]).length
  const left = Object.keys(old).filter((pid) => now[pid] !== old[pid] && kept[pid] === old[pid]).length
  expect([done > 0, left > 0]).toEqual([true, true])
  const next = await open(root)
  workers.matchDescriptors.mockClear()
  await match(next, usual, await opfs.loadRunJournal(PROJECT, 'match'))
  expect(await contents(next)).toEqual(expected)
  expect(counts(next)).toEqual(counted)
  // (each pair once: those saved after the Cancel are not matched again)
  expect(workers.matchDescriptors).toHaveBeenCalledTimes(15 - matched)
})

// ── What comes after ──

const pairsOf = ({ pairs }, uuid) => pairs.filter(([pid]) => pid.includes(uuid))
// `b`, which the matching before did not detect again.
const detectAgain = ({ images }) => images.detectOne('id-b', { ...DETECT, maxDim: 800 })

it('Retry does not put descriptors of an earlier detection beside the keypoints of a later one', async () => {
  const { root, project } = await prepared('detect')
  const b = project.images.images[1]
  await opfs.deleteDescriptors(PROJECT, featureStem(b))
  root.disk.refuse = () => {
    throw new DOMException('The storage is full', 'QuotaExceededError')
  }
  expect(await project.images.restoreDescriptors([b])).toMatchObject({ made: 0, failed: ['b.jpg'] })
  root.disk.refuse = null
  await (
    await detectAgain(project)
  ).saved
  expect.soft(persistenceFailures.value).toEqual([])
  await retryPersistence()
  expect((await contents(await open(root))).photos[1][2]).toBe(1)
})

it.each([
  [
    'whose detection failed before',
    async () => vi.mocked(workers.detectKeypoints).mockRejectedValueOnce(new Error('x')),
  ],
  ['whose keypoints were not there', ({ images }) => void (images.images[1].kpStatus = 'error')],
])('a photo %s keeps no pairs of its old keypoints', async (_name, first) => {
  const { root, project } = await prepared('detect')
  await first(project)
  if (project.images.images[1].kpStatus === 'done') await detectAgain(project)
  expect(project.images.images[1].kpStatus).toBe('error')
  await (
    await detectAgain(project)
  ).saved
  await flushPersistence()
  for (const holds of [await contents(project), await contents(await open(root))])
    expect([holds.photos[1][2], pairsOf(holds, 'b')]).toEqual([1, []])
})

// As in a project from before detections had IDs, which its documents say nothing of.
it.each([
  ['an ID', false],
  ['no ID', true],
])('keypoints deleted at any moment, from a detection with %s, take their pairs with them', async (_name, old) => {
  if (old) vi.mocked(newFeaturesId).mockReturnValue(null)
  const { root, project } = await prepared('detect')
  for (const left of await statesDuring(root, async () => project.images.clearKeypoints('id-a'))) {
    const holds = await contents(await open(left))
    expect(holds.photos[0][2] === null).toBe(!pairsOf(holds, 'a').length)
  }
})

it('no feature file is left of a photo removed at any moment', async () => {
  const { root, project } = await prepared('detect')
  for (const left of await statesDuring(root, async () => project.images.removeImage('id-a'))) {
    const { images } = await open(left)
    await flushPersistence()
    const files = Object.keys(await treeOf(left)).filter((path) => /\/(keypoints|descriptors)\//.test(path))
    expect(files).toHaveLength(2 * images.images.length)
  }
})

const OTHER = {
  'removed': ({ images }) => images.removeImage('id-a'),
  'without keypoints': ({ images }) => images.clearKeypoints('id-a'),
  'given other features': ({ images }) =>
    images.importFeatures([
      { uuid: 'a', ...featuresOf(0, false), keypoints: asKeypoints(featuresOf(0, false).keypoints) },
    ]),
}
it.each(['detect', 'match'].flatMap((stage) => Object.keys(OTHER).map((what) => [stage, what])))(
  'a %s run whose unsaved photo is then %s is over once the rest is saved',
  async (stage, what) => {
    const { root, project } = await prepared(stage)
    // Every file of the new features of `a` is refused, and nothing else.
    const stem = featureStem(project.images.images[0])
    root.disk.refuse = (name) => {
      if (name.startsWith('a.') && !name.startsWith(stem)) throw new DOMException('Full', 'QuotaExceededError')
    }
    await STEPS[stage].run(project)
    await flushPersistence().catch(() => {})
    expect(await opfs.loadRunJournals(PROJECT)).toHaveLength(1)
    root.disk.refuse = null
    await OTHER[what](project)
    await retryPersistence()
    expect(await opfs.loadRunJournals(PROJECT)).toEqual([])
    await contents(await open(root))
  },
)

describe.each(['detect', 'match'])('%s on a storage that is full', (stage) => {
  it.each([
    ['from any write on', false],
    ['for any one write', true],
  ])(
    'loses nothing when it is full %s',
    async (_name, once) => {
      const { root: start, before } = await prepared(stage)
      const whole = await open(start.copy())
      await STEPS[stage].run(whole)
      const expected = await contents(whole)
      expect(expected).not.toEqual(before)
      const writes = await atEveryRefusedWrite(
        start,
        async (root, { at, free }) => {
          discardAllPersistenceFailures()
          const project = await open(root)
          await STEPS[stage].run(project)
          await flushPersistence().catch(() => {})
          free()
          const closing = root.copy()
          // There is room again, and the user presses Retry: all is saved, and no run is left to
          // continue, over what may come after it.
          await retryPersistence()
          const { journals, holds } = await continued(root, stage)
          expect(holds, at()).toEqual(expected)
          expect(journals, at()).toBe(0)
          // Or the tab is closed: what was there before the run, or the run to go on with.
          await discarded(closing.copy())
          const closed = await continued(closing, stage)
          expect([before, expected], at()).toContainEqual(closed.holds)
        },
        { once },
      )
      expect(writes).toBeGreaterThan(5)
    },
    60_000,
  )
})
