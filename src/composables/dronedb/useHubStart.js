// What the Hub build does around the application: start from the address (a launch of the
// Hub, or a project), bind the projects to the signed-in user, get the photos of a
// dataset, and guard work that is not in the dataset.
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { launchStorageKey, readLaunchRecord } from '../../core/dronedb/launchRecord.js'
import { baseName } from '../../core/dronedb/paths.js'
import { useGcpsStore } from '../../stores/useGcpsStore.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { useModalsStore } from '../../stores/useModalsStore.js'
import { usePosesStore } from '../../stores/usePosesStore.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import * as opfs from '../../utils/opfs.js'
import { flushPersistence } from '../../utils/persistence.js'
import { prefGet, prefRemove, prefSet } from '../../utils/localPrefs.js'
import { freeProjectName, hasUnsavedChanges } from '../../utils/dronedb/launchRules.js'
import { pendingPhotos } from '../../utils/dronedb/pendingPhotos.js'
import { fmtBytes, t } from '../useI18n.js'
import { useLog } from '../useLog.js'
import { useUiSettings } from '../useUiSettings.js'
import { createPhotoImport, pendingList } from './photoImport.js'
import { useDroneDb } from './useDroneDb.js'
import { crsChoiceText, launchCrs, NEW_PROJECT_CRS, setLaunchCrs } from './useHubStart.crs.js'
import { chooseFolder } from './useHubStart.folder.js'
import { openDatasetProject } from './useOpenDatasetProject.js'
import { useRevisionTracking } from './useRevisionTracking.js'

const STORAGE_PROBE = 'websfm.storageProbe'

// A private window or a site with blocked storage keeps neither the launch nor the session.
function storageWorks() {
  const works = prefSet(STORAGE_PROBE, '1') && prefGet(STORAGE_PROBE) === '1'
  prefRemove(STORAGE_PROBE)
  return works
}

/**
 * Take a launch for this tab: a duplicate of the tab would make a second project from it.
 * → the call that gives it back, or null when another tab has it. A closed tab gives it back.
 */
function claimLaunch(launchId) {
  const locks = globalThis.navigator?.locks
  if (!locks?.request) return () => {}
  return new Promise((resolve, reject) => {
    locks
      .request(`websfm:launch:${launchId}`, { ifAvailable: true }, (lock) => {
        if (!lock) return resolve(null)
        return new Promise((release) => resolve(release))
      })
      .catch(reject)
  })
}

function setAddress(params) {
  const query = new URLSearchParams(params).toString()
  globalThis.history.replaceState(globalThis.history.state, '', `${location.pathname}${query ? `?${query}` : ''}`)
}

/**
 * @param {object} lifecycle from useProjectLifecycle: openOnStart, openProject,
 *   handleCreateProject, projectLoading; from the pipeline host: isBusy, cancelRun
 * @returns a reactive object: `screen`, `importing`, `chosenCrs`, `unsaved`, `leaving`,
 *   `durableRefused`, the session, and what the Hub's overlay and the application call
 */
export function useHubStart({ openOnStart, openProject, handleCreateProject, projectLoading, isBusy, cancelRun }) {
  const { log } = useLog()
  const droneDb = useDroneDb()
  const projects = useProjectsStore()
  const images = useImagesStore()
  const { openLastProject } = useUiSettings()
  // Before anything can list them: no project shows until the user is known.
  projects.setCurrentUser(null, { restrict: true })

  const started = ref(false)
  /** A message in place of the application: { kind, detail? } or null. */
  const screen = ref(null)
  // After a sign-out the page is covered until the same user is back (another one gets it
  // loaded again); what runs goes on below. Worked out, not set, so that no step of a
  // launch that is going on takes the cover away.
  const signedOut = computed(() => started.value && ['signedOut', 'otherUser'].includes(droneDb.sessionState.value))
  const shown = computed(() =>
    signedOut.value
      ? { kind: 'signedOut', detail: projects.currentProjectId ? t('dronedb.screen.projectKept') : '' }
      : screen.value,
  )
  const leaving = ref(false)
  const durableRefused = ref(false)
  let launch = null // { key, id, record, release } while its project is not made

  const show = (kind, detail = '') => {
    screen.value = { kind, detail }
  }

  // ── The photos ──────────────────────────────────────────────────────────────
  const recordsByPath = () =>
    new Map(
      images.images
        .filter((img) => img.datasetPath)
        .map((img) => [img.datasetPath, { id: img.id, uuid: img.uuid, hasMeta: !!img.meta }]),
    )

  // The baseline of "unsaved" moves with what the launch does only while the project held
  // no other work: what the user did meanwhile stays unsaved.
  async function asPartOfLaunch(work) {
    const id = projects.currentProjectId
    await projects.refreshRevision(id)
    const clean = !hasUnsavedChanges(projects.currentProject)
    await work()
    // The camera positions follow the photos after a while: now, so that they count too.
    await usePosesStore().syncExifPoses()
    await nextTick() // store watchers that schedule saves
    await flushPersistence()
    if (clean) await setBaseRevision(id)
  }

  const addPhotos = (files, datasetPhotos) =>
    asPartOfLaunch(async () => {
      await images.addImages(files, null, { datasetPhotos, fromStorage: true })
      await images.flushPendingWork()
      // The thumbnails are read from the downloaded files, which go next.
      const paths = new Set([...datasetPhotos.values()].map((p) => p.path))
      await Promise.all(
        images.images.filter((img) => paths.has(img.datasetPath)).map((img) => images.requestThumbnail(img)),
      )
    })

  async function chooseCrs(gcpText) {
    const id = projects.currentProjectId
    await images.flushPendingWork() // the metadata of the photos
    const chosen = await launchCrs({ current: projects.currentCrs, photos: images.images, gcpText })
    if (!chosen || projects.currentProjectId !== id) return null
    await asPartOfLaunch(() => setLaunchCrs(chosen.code))
    log(crsChoiceText(chosen), 'info', 'Project')
    return chosen
  }

  async function setBaseRevision(id) {
    await projects.setDatasetLink(id, { baseRevision: await projects.refreshRevision(id) })
  }

  // The GCP list goes through the import dialog, which asks for the accuracy.
  function importGcps({ name, text }) {
    const modals = useModalsStore()
    useGcpsStore() // created before the dialog commits into it
    modals.gcpImportGeojson = null
    modals.gcpImportCrs = null
    modals.gcpImportText = text
    modals.gcpImportName = name
    modals.importKindDeclared = true
    modals.gcpImportOpen = true
    return new Promise((resolve) => {
      const stop = watch(
        () => modals.gcpImportOpen,
        (open) => {
          if (open) return
          stop()
          resolve()
        },
      )
    })
  }

  const photoImport = createPhotoImport({
    api: droneDb.api,
    storage: pendingPhotos,
    library: {
      current: () => projects.currentProjectId,
      photos: recordsByPath,
      storedSize: async (projectId, uuid) => (await opfs.getProjectFile(projectId, `images/${uuid}`))?.size ?? null,
      add: addPhotos,
      remove: (id) => images.removeImage(id),
    },
    chooseCrs,
    importGcps,
    onError: (message) => log(`Getting the photos from the dataset failed: ${message}`, 'error', 'Import'),
  })

  function askForDurableStorage() {
    opfs
      .ensureDurableStorage()
      .then((r) => {
        durableRefused.value = r.supported && !r.durable
      })
      .catch(() => {})
  }

  // ── A project from the launch's photos ──────────────────────────────────────
  function finishLaunch(projectId) {
    prefRemove(launch.key)
    launch.release()
    launch = null
    screen.value = null
    setAddress({ project: projectId })
  }

  async function createFromPhotos() {
    const { record, id: launchId } = launch
    screen.value = null
    const list = pendingList(record)
    const dirHandle = await chooseFolder({
      bytes: list.totalBytes,
      message: t('dronedb.folder.message', { size: fmtBytes(list.totalBytes) }),
    })
    const name = freeProjectName(
      baseName(record.folder) || record.ds,
      projects.visibleProjects.map((p) => p.name),
    )
    const created = await handleCreateProject({
      name,
      sceneType: 'aerial',
      crs: NEW_PROJECT_CRS,
      dirHandle,
      reopen: false,
    })
    if (!created) return show('createFailed')
    const id = projects.currentProjectId
    // The list first: once the record is gone it is all that says what is still to come.
    await pendingPhotos.write(id, list)
    const { org, ds, folder, limits } = record
    await projects.setDatasetLink(id, {
      org,
      ds,
      folder,
      limits,
      limitsScope: record.memBudgetScope ?? null,
      launchId,
    })
    finishLaunch(id)
    // Opened as any project: opening adds documents that creating does not, which would
    // else count as the user's work after a reload. It also starts on the photos.
    await openProject(id)
  }

  async function openProjectFile() {
    screen.value = null
    const result = await openDatasetProject(launch.record, { droneDb, openProject })
    if (!result.ok) return show('projectFailed', result.reason)
    finishLaunch(result.id)
  }

  const startLaunch = () => (launch.record.project ? openProjectFile() : createFromPhotos())

  async function fromLaunch(launchId) {
    const release = await claimLaunch(launchId)
    if (!release) return show('elsewhere')
    try {
      return await followLaunch(launchId, release)
    } finally {
      // Kept while the project is not made: the user can try again.
      if (!launch) release()
    }
  }

  async function followLaunch(launchId, release) {
    // A reload between making the project and removing the record must not make two.
    const made = projects.visibleProjects.find((p) => p.dataset?.launchId === launchId)
    if (made) {
      const key = launchStorageKey(launchId)
      if (key) prefRemove(key)
      setAddress({ project: made.id })
      return openOnStart({ openLast: true, projectId: made.id })
    }
    const read = readLaunchRecord(launchId, { getItem: prefGet })
    if (!read.ok) return show(read.reason)
    if (read.record.userId !== droneDb.userId.value) return show('otherUser')
    launch = { key: launchStorageKey(launchId), id: launchId, record: read.record, release }
    return startLaunch()
  }

  // ── Start ───────────────────────────────────────────────────────────────────
  // One at a time: a second run of a launch would make a second project.
  let routing = null
  function oneRoute(follow) {
    screen.value = null
    routing ??= follow().finally(() => {
      routing = null
    })
    return routing
  }
  // The record of a launch is kept in memory, so trying again does not depend on its age.
  const route = () => oneRoute(launch ? async () => startLaunch() : followAddress)

  async function followAddress() {
    const params = new URLSearchParams(location.search)
    const launchId = params.get('launch')
    if (launchId) return fromLaunch(launchId)
    return openOnStart({ openLast: openLastProject.value, projectId: params.get('project') })
  }

  function bindUser() {
    projects.setCurrentUser(droneDb.userId.value, { restrict: true })
  }

  // Another user signed in: nothing of this page may be theirs, so it is loaded again.
  async function leave() {
    leaving.value = true
    photoImport.pause()
    cancelRun()
    try {
      await images.flushPendingWork()
      await flushPersistence()
    } catch (error) {
      log(`Saving before the user changed failed: ${error?.message ?? error}`, 'error', 'Project')
    }
    const launchId = new URLSearchParams(location.search).get('launch')
    setAddress(launchId ? { launch: launchId } : {})
    location.reload()
  }

  async function start() {
    if (!storageWorks()) return show('storage')
    droneDb.start()
    bindUser()
    started.value = true
    watch(droneDb.sessionState, (state) => {
      if (state === 'otherUser') return leave()
      bindUser()
      if (state === 'ok' && screen.value?.kind === 'signedOut') return route()
      // With no project open there is nothing to keep in view.
      if (state !== 'ok' && !projects.currentProjectId) show('signedOut')
    })
    if (!droneDb.userId.value) return show('signedOut')
    return route()
  }

  watch(
    () => projects.currentProjectId,
    (id) => {
      if (photoImport.state.projectId && photoImport.state.projectId !== id) photoImport.reset()
      const params = new URLSearchParams(location.search)
      if (started.value && id && params.has('project')) setAddress({ project: id })
    },
  )

  useRevisionTracking({
    busy: () => isBusy() || projectLoading.value || ['downloading', 'adding'].includes(photoImport.state.phase),
    onError: (message) => log(`Checking for unsaved changes failed: ${message}`, 'warn', 'Project'),
  })

  return reactive({
    screen: shown,
    leaving,
    durableRefused,
    importing: photoImport.state,
    /** The system chosen for the project, until the user takes another one. */
    chosenCrs: computed(() => {
      const { crs } = photoImport.state
      return crs?.code === projects.currentCrs ? crs : null
    }),
    unsaved: computed(() => !leaving.value && hasUnsavedChanges(projects.currentProject)),
    sessionState: droneDb.sessionState,
    throttled: droneDb.throttled,
    start,
    blocked: show,
    retryLaunch: route,
    continueSession: () => droneDb.session.continue(),
    /** A project was opened: its photos still to come are fetched. */
    onProjectOpened(id) {
      if (!projects.currentProject?.dataset) return
      askForDurableStorage()
      return photoImport.run(id)
    },
    retryPhotos: () => photoImport.run(projects.currentProjectId),
    skipPhotos: () => photoImport.skipFailed(),
    pausePhotos: () => photoImport.pause(),
  })
}
