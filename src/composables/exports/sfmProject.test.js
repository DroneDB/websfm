// The SfM project export in the runs' slot: what it reads, what it says is missing, Cancel.
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { SparsePoints } from '../../core/sfm/sparsePoints.js'
import { keypointsFromObjects } from '../../core/features/keypoints.js'
import * as opfs from '../../utils/opfs.js'
import * as database from '../../workers/colmapDbClient.js'
import { dialogRunTitle } from '../useDialogBusy.js'
import { usePipeline } from '../usePipeline.js'

const saved = []
vi.mock('../../utils/download.js', () => ({ downloadBlob: (name) => saved.push(name) }))
const { createSfmProjectExports } = await import('./sfmProject.js')

const uuids = ['a', 'b']
let lines, projects, imagesStore, pipeline, doExportColmap, matchStore

beforeEach(() => {
  setActivePinia(createPinia())
  vi.restoreAllMocks()
  saved.length = 0
  lines = []
  const camera = {
    R: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    t: [0, 0, 0],
    K: { fx: 9, fy: 9, cx: 5, cy: 5 },
  }
  const points = SparsePoints.fromRecords([{ x: 0, y: 0, z: 5, views: uuids.map((uuid) => [uuid, 0]) }])
  const images = ref(
    uuids.map((uuid) => ({
      uuid,
      name: `${uuid}.jpg`,
      kpStatus: 'done',
      kpCount: 1,
      meta: { width: 10, height: 10 },
      descNorm: 'root',
      detectSettings: { maxDim: 10 },
    })),
  )
  projects = { isPersisting: true, currentProjectId: 'p1' }
  imagesStore = {
    readKeypoints: vi.fn(async () => keypointsFromObjects([{ x: 1, y: 1 }])),
    restoreDescriptors: vi.fn(async () => ({ made: 0, failed: [], cancelled: false })),
  }
  matchStore = ref(new Map([['a--b', { idA: 'a', idB: 'b', status: 'done', nMatches: 1, F: null }]]))
  vi.spyOn(opfs, 'loadDescriptors').mockImplementation(async (id) => (id === 'p1' ? new Uint8Array(128) : null))
  vi.spyOn(database, 'exportColmapDatabase').mockResolvedValue(new Uint8Array(1))
  pipeline = usePipeline({ images })
  ;({ doExportColmap } = createSfmProjectExports({
    images,
    imagesStore,
    log: (message, level) => lines.push([level, message]),
    matchStore,
    matchesStore: {
      streamPairMatches: async (entries, onPair) => {
        for (const e of entries) await onPair(e, new Uint32Array(2))
      },
    },
    progress: pipeline.progress,
    projectBase: () => 'site',
    projects,
    sensors: ref([]),
    sparseCloud: () => ({ cameras: new Map(uuids.map((uuid) => [uuid, camera])), points }),
    summary: ref(null),
    swapPairs: (m) => m,
  }))
})
const exported = () => vi.mocked(database.exportColmapDatabase).mock.calls[0][0]

it('holds the slot of the runs, and reads the project it began with', async () => {
  let other = 'not tried'
  imagesStore.restoreDescriptors.mockImplementation(async () => {
    other = pipeline.progress.open('Match Features', 1, null)
    // Another project's state in the same refs.
    projects.currentProjectId = 'p2'
    matchStore.value = new Map()
    return { made: 0, failed: [], cancelled: false }
  })
  await doExportColmap({ format: 'database' })
  expect(other).toBeNull()
  expect(exported().pairs).toHaveLength(1)
  expect(exported().features.every((f) => f.descriptors)).toBe(true)
  expect(lines.map(([level]) => level)).toEqual(['success'])
  expect(saved).toEqual(['site-database.db'])
})

it.each([
  ['descriptors', () => vi.mocked(opfs.loadDescriptors).mockResolvedValue(null)],
  [
    'keypoints',
    () =>
      // As the store does it: a file that is gone is taken off the photo's record.
      imagesStore.readKeypoints.mockImplementation(async (img) => {
        Object.assign(img, { kpStatus: 'error', kpCount: 0 })
        return null
      }),
  ],
  ['pairs', () => (matchStore.value = new Map())],
])('does not call a file without its %s a success', async (_, lose) => {
  lose()
  await doExportColmap({ format: 'database' })
  expect(saved).toHaveLength(1)
  expect(lines.map(([level]) => level)).toEqual(['warn'])
})

it('writes no file after a Cancel, which is no failure, and lets the slot go', async () => {
  imagesStore.restoreDescriptors.mockImplementation(async (_list, { shouldCancel }) => {
    pipeline.cancelRun()
    return { made: 0, failed: [], cancelled: shouldCancel() }
  })
  await doExportColmap({ format: 'database' })
  expect(saved).toEqual([])
  expect(database.exportColmapDatabase).not.toHaveBeenCalled()
  expect(lines.map(([level]) => level)).toEqual(['info'])
  expect(pipeline.progressOpen.value).toBe(false)
  expect(dialogRunTitle.value).toBeNull()
})
