// One browser profile with its stores, over a fake dataset, for the DroneDB composables.
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import { vi } from 'vitest'
import { memoryDirectory, storageNavigator } from '../../stores/testOpfs.js'
import { useGcpsStore } from '../../stores/useGcpsStore.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { createDatasetClient } from '../../utils/dronedb/dataset.js'
import { datasetRoute, fakeApi, memoryPhotoFolder } from '../../utils/dronedb/fakeRegistry.testutil.js'
import { createUploader } from '../../utils/dronedb/uploads.js'
import { flushPersistence } from '../../utils/persistence.js'
import { createSaveToDataset } from './useSaveToDataset.js'

export const AT = { org: 'acme', ds: 'quarry' }
export const SAVE_PATH = 'local_processing/Quarry/Quarry.websfm'

export function connect(server) {
  const { api, sleep, now } = fakeApi((call) => server.route(call))
  const droneDb = {
    api,
    uploader: createUploader({ api, sleep, now }),
    userId: ref('u1'),
    sessionState: ref('ok'),
    session: { continue: vi.fn() },
    datasetClient() {
      const { org, ds } = useProjectsStore().currentProject.dataset
      return createDatasetClient({ api, org, ds })
    },
  }
  return droneDb
}

export function browser({ server = datasetRoute(), root = memoryDirectory() } = {}) {
  vi.stubGlobal('navigator', storageNavigator(root))
  setActivePinia(createPinia())
  const projects = useProjectsStore()
  const images = useImagesStore()
  const gcps = useGcpsStore()
  const storage = memoryPhotoFolder()
  return { server, root, projects, images, gcps, storage, droneDb: connect(server), log: vi.fn() }
}

export async function openLocal({ projects, images }, id) {
  await projects.openPlan(id)
  const data = await projects.switchProject(id)
  projects.endSwitch()
  await images.restoreImages(data.images, id, null, { groups: data.imageGroups })
  return true
}

/** A project of the dataset with two of its photos. */
export async function datasetProject(env, { name = 'Quarry' } = {}) {
  const { projects, images, server } = env
  const id = await projects.createProject(name, 'aerial', 'EPSG:32632')
  projects.endSwitch()
  const files = ['a.jpg', 'b.jpg'].map((n) => new File([`photo ${n}`], n, { type: 'image/jpeg', lastModified: 5 }))
  const datasetPhotos = new Map()
  for (const file of files) {
    const path = `f1/${file.name}`
    server.put(path, `photo ${file.name}`)
    datasetPhotos.set(file, { path, hash: (await server.entry(path)).hash, name: file.name })
  }
  const dims = { width: 4000, height: 3000 }
  await images.addImages(files, null, { datasetPhotos, extras: new Map(files.map((f) => [f, { dims }])) })
  await images.save()
  await flushPersistence()
  await projects.setDatasetLink(id, { ...AT, limits: { detail: 'medium' } })
  return id
}

export function saver(env, options) {
  return createSaveToDataset({ ...env, flush: () => flushPersistence(), ...options })
}

/** Open the dialog and press Save. */
export async function saveNow(save) {
  await save.open()
  await save.save()
  return save.state
}
