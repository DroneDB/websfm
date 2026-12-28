// A tab that dies at any moment of a matching run: after every single change of the storage
// the project is opened again from what is there, the stopped run is continued as the user is
// asked to, and the project must then hold what an unbroken run leaves. The storage is in
// memory, and detector and matcher are fakes that answer by the photos.
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as opfs from '../../utils/opfs.js'
import * as workers from '../../workers/computeClient.js'
import { photoUrl } from '../../utils/photoSource.js'
import { memoryDirectory, storageNavigator } from '../testOpfs.js'
import { useImagesStore } from '../useImagesStore.js'
import { useMatchesStore } from '../useMatchesStore.js'
import { useModelsStore } from '../useModelsStore.js'
import { useProjectsStore } from '../useProjectsStore.js'

vi.mock('../../workers/computeClient.js', async (importOriginal) => ({ ...(await importOriginal()), POOL_SIZE: 4 }))

const PROJECT = 'p1'
const DIM = 128
const F = [
  [0, -0.3, 0.2],
  [0.4, 0, -1.1],
  [-0.25, 0.9, 0.05],
]
const PHOTOS = [...'abcdef']
const DIAG = Object.fromEntries(
  ['detectWidth', 'natW', 'detectHeight', 'natH', 'rawFound', 'capped', 'suppressed', 'maskedPreCap', 'maskedDropped']
    .concat(['kept', 'respP50', 'respP95', 'minResponse', 'scoreP50', 'scoreP95'])
    .map((k) => [k, 0]),
)
// Matches found in a pair: `a` to `d` hold together and `e`, `f` stand apart, until the photos
// of a pair across are detected again: both at full size, or the one that is turned.
let turning
const found = (a, b) =>
  (a.again && b.again) || (turning && (a.again || b.again)) ? 150 : a.apart === b.apart ? 120 : 3

// The features of a photo: its place and whether it was detected again, in its descriptors.
const featuresOf = (place, again) => {
  const n = again ? 170 : 160
  const data = Float32Array.from({ length: 6 * n }, (_, i) =>
    i % 6 === 0 ? ((i / 6) % 20) * 50 : i % 6 === 1 ? Math.floor(i / 120) * 50 : 0,
  )
  return { keypoints: { data, rgb: null }, descriptors: new Uint8Array(DIM * n).fill(2 * place + again), ms: 1 }
}
const photoOf = (desc) => ({ again: desc[0] % 2 === 1, apart: desc[0] >> 1 >= 4 })

// The first detection of a photo gives its features, any later one (at full size, or turned)
// those that match across.
const original = (uuid) => new File(['pixels'], uuid)
beforeEach(() => {
  vi.spyOn(opfs, 'loadImageBlob').mockImplementation(async (_p, uuid) => original(uuid))
  vi.spyOn(workers, 'detectKeypoints').mockImplementation(async (photo, { detector, maxDim, turn }) => ({
    ...featuresOf(PHOTOS.indexOf(photo.name), maxDim > 400 || turn > 0),
    detector,
    descDim: DIM,
    diag: { ...DIAG, scale: maxDim > 400 ? 1 : 0.4 },
  }))
  vi.spyOn(workers, 'matchDescriptors').mockImplementation(async (dA, dB) => {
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
  vi.unstubAllGlobals()
})

async function open(root) {
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  projects.persistenceAvailable = true
  projects.projects = [{ id: PROJECT, name: 'test', sceneType: 'object' }]
  projects.currentProjectId = PROJECT
  vi.spyOn(useModelsStore(), 'ensureReady').mockResolvedValue(true)
  const images = useImagesStore()
  const saved = await opfs.readProject(PROJECT)
  if (saved) await images.restoreImages(saved.images, PROJECT)
  await useMatchesStore().restore({ projectId: PROJECT })
  return { images, matches: useMatchesStore() }
}

const MATCH = { strategy: 'exhaustive', subsetGate: false, _journalMs: 0 }
const match = ({ images, matches }, settings, resume = null) =>
  matches.matchAll(images.images, { ...MATCH, ...settings }, null, () => false, { resume })

// What the project holds: each photo's features, and each pair with its matches, in order.
async function contents({ images, matches }) {
  const photos = []
  for (const im of images.images) {
    const kps = await images.readKeypoints(im)
    const desc = await opfs.loadDescriptors(PROJECT, im.uuid)
    photos.push([im.uuid, im.kpStatus, im.kpCount, kps?.length, desc?.length / DIM, im.detectSettings?.turn])
  }
  const pairs = []
  for (const [pid, e] of matches.matchStore)
    pairs.push([pid, e.status, e.inlierCount, (await matches.readPairMatches(pid)).length / 2])
  return { photos, pairs }
}

it.each([
  ['at full size', { detector: 'sift', maxDim: 400 }, 0],
  ['turned', { detector: 'aliked', maxDim: 400 }, 180],
])(
  'goes on from any moment of a run that detects photos again %s',
  async (_name, detect, turn) => {
    turning = turn > 0
    const snapshots = []
    const root = memoryDirectory('', { onChange: (dir) => watch && snapshots.push(dir.copy()) })
    let watch = false
    const whole = await open(root)
    whole.images.images = PHOTOS.map((uuid) => ({
      ...{ id: `id-${uuid}`, uuid, name: `${uuid}.jpg`, url: photoUrl(original(uuid)), kpStatus: null },
      meta: { width: 1000, height: 1000 },
    }))
    await whole.images.detectAll(detect)
    const before = await contents(whole)
    watch = true
    await match(whole)
    watch = false
    const expected = await contents(whole)
    expect(expected.photos.find(([uuid]) => uuid === 'e').at(-1)).toBe(turn)
    expect(expected.pairs.find(([pid]) => pid === 'a--e')[2]).toBe(150)
    expect(expected.pairs.find(([pid]) => pid === 'e--f')[2]).toBe(150)
    expect(expected).not.toEqual(before)
    expect(snapshots.length).toBeGreaterThan(30)

    const phases = new Set()
    for (const [i, left] of snapshots.entries()) {
      const next = await open(left)
      const journals = await opfs.loadRunJournals(PROJECT)
      const at = `change ${i + 1} of ${snapshots.length}, journal ${journals[0]?.phase ?? 'none'}`
      // One stopped run is offered, whatever it was doing.
      expect(
        journals.map((j) => j.stage).filter((s) => s !== 'match'),
        at,
      ).toEqual([])
      for (const journal of journals) {
        phases.add(journal.phase)
        await match(next, {}, journal)
      }
      expect(await contents(next), at).toEqual(expected)
      expect(await opfs.loadRunJournals(PROJECT), at).toEqual([])
      expect(await contents(await open(left)), at).toEqual(expected)
    }
  },
  60_000,
)
