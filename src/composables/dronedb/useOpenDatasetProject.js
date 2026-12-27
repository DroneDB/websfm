// Opening a project file of a dataset, from a launch record that names one, and getting
// the photos the file only refers to. Everything that can be refused is checked by reading
// a few ranges of the file, before the download.
import { reactive } from 'vue'
import { formatBytes } from '../../core/formatBytes.js'
import { datasetOpenAction } from '../../core/dronedb/projectState.js'
import { baseName } from '../../core/dronedb/paths.js'
import { downloadUrl } from '../../core/dronedb/urls.js'
import { exceededLimits, storageTooSmall } from '../../core/dronedb/openChecks.js'
import { isFolderProject } from '../../core/io/folderProject.js'
import * as opfs from '../../utils/opfs.js'
import { readProjectFileInfo } from '../../utils/projectFile.js'
import { createDatasetClient } from '../../utils/dronedb/dataset.js'
import { createDownloadQueue } from '../../utils/dronedb/downloads.js'
import { isAbort } from '../../utils/dronedb/errors.js'
import { pendingPhotos } from '../../utils/dronedb/pendingPhotos.js'
import { openRangeBlob } from '../../utils/dronedb/rangeBlob.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { closedElsewhere } from '../projectElsewhere.js'
import { chooseDialog, confirmDialog } from '../useConfirmations.js'
import { fmtBytes, t, txError } from '../useI18n.js'
import { useLog } from '../useLog.js'
import { takesProjectFile } from '../useProjectLifecycle.js'
import { useDroneDb } from './useDroneDb.js'
import { flushProjectWork } from './flushProjectWork.js'
import { chooseFolder, reachProject } from './useHubStart.folder.js'

// ── Opening ───────────────────────────────────────────────────────────────────

/** The open that is running: `phase` null, 'reading' or 'unpacking'; `waiting` while the
 *  server or the connection is away, after which it goes on. */
export const openState = reactive({ phase: null, waiting: false, name: '', done: 0, total: 0 })
let opening = null

export const cancelOpen = () => opening?.abort()

async function browserStorage() {
  const estimate = await opfs.getQuota().catch(() => null)
  const free = Number.isFinite(estimate?.quota) ? Math.max(0, estimate.quota - (estimate.usage ?? 0)) : null
  // Only Chromium has userAgentData, and only it bounds what it reports.
  return { free, capped: !!globalThis.navigator?.userAgentData }
}

const dateText = (value) => (value ? new Date(value).toLocaleString() : '—')

// Bytes of the referenced photos that a local copy does not already hold.
async function photoBytes(client, references, localId, signal) {
  const local = localId ? await opfs.readProject(localId) : null
  const held = new Map((local?.images ?? []).map((r) => [r.uuid, r.hash]))
  const wanted = []
  for (const ref of references) {
    if (held.get(ref.uuid) === ref.hash && (await opfs.getProjectFile(localId, `images/${ref.uuid}`))) continue
    wanted.push(ref)
  }
  const entries = await client.entries(
    wanted.map((r) => r.path),
    { signal },
  )
  return wanted.reduce((n, r) => n + (entries.get(r.path)?.hash === r.hash ? entries.get(r.path).size : 0), 0)
}

function capacityMessage(over) {
  const lines = over.map(({ limit, value, max }) => t(`dronedbSave.open.limit.${limit}`, { value, max }))
  return t('dronedbSave.open.tooLarge', { limits: lines.join(' ') })
}

function reasonOf(error) {
  // A file of the user's folder has a name the project needs.
  if (error?.code === 'occupied') return t('dronedbSave.open.occupied', { file: error.path })
  if (error?.code === 'newer-format' || error?.code === 'newer-build') return t('dronedbSave.open.newer')
  if (error?.code === 'other-format') return txError(error)
  if (error?.code === 'not-project' || error?.code === 'invalid')
    return t('dronedbSave.open.invalid', { detail: error.message })
  return error?.message ?? String(error)
}

/**
 * Open the project file `record.project` of `record.org` / `record.ds`.
 *
 * The caller has checked the record, that its user is the signed-in one, and has bound
 * the projects store to that user. On `ok` it removes the record and puts
 * `?project=<id>` in the address; otherwise it shows `reason`, with "Try again", so a
 * call that did not finish must leave nothing that stops the next one.
 *
 * @param {object} record a launch record with `project` set (core/dronedb/launchRecord.js)
 * @param {object} context
 * @param {ReturnType<typeof import('./useDroneDb.js').useDroneDb>} context.droneDb
 * @param {(id: string) => Promise<boolean>} context.openProject open a local project in the window
 * @returns {Promise<{ ok: true, id: string } | { ok: false, reason: string }>}
 */
export async function openDatasetProject(
  record,
  { droneDb, openProject, confirm = confirmDialog, choose = chooseDialog, storage = browserStorage },
) {
  const { log } = useLog()
  const projects = useProjectsStore()
  const { org, ds, project: path, limits } = record
  const limitsScope = record.memBudgetScope ?? null // what the memory budget counts
  const controller = new AbortController()
  const { signal } = controller
  opening = controller
  const show = (phase) => Object.assign(openState, { phase, waiting: false, name: baseName(path), done: 0, total: 0 })

  function onWaiting(waiting) {
    if (openState.waiting === waiting) return
    openState.waiting = waiting
    if (waiting)
      log(`No answer from the server: the download of "${path}" waits and goes on by itself`, 'warn', 'Project')
  }

  // The progress gives way to a question about folders, which the user then sees.
  const asking = (question) => async (options) => {
    openState.phase = null
    const answer = await question(options)
    show('reading')
    return answer
  }

  const refused = (reason) => {
    log(`Opening "${path}" from DroneDB stopped: ${reason}`, 'warn', 'Project')
    return { ok: false, reason }
  }
  const cancelled = () => refused(t('dronedbSave.open.cancelled'))

  // The dataset and the path are those the user opened the file from.
  async function openLocal(id, limitsToKeep) {
    await projects.setDatasetLink(id, { org, ds, path, limits: limitsToKeep, limitsScope })
    return showProject(id)
  }

  async function showProject(id) {
    openState.phase = null
    if (!(await openProject(id))) return refused(t('dronedbSave.open.couldNotOpen'))
    return { ok: true, id }
  }

  try {
    show('reading')
    const api = droneDb.api
    const client = createDatasetClient({ api, org, ds })
    const entry = await client.entry(path, { signal })
    if (!entry) return refused(t('dronedbSave.open.missingFile'))
    const file = await openRangeBlob(api, downloadUrl(org, ds, path), { signal, onWaiting })
    // Refuses a file of a newer version here, before the download.
    const info = await readProjectFileInfo(file)
    const summary = info.dataset?.summary ?? null

    const over = summary ? exceededLimits(summary, limits) : []
    if (over.length) {
      openState.phase = null
      const openAnyway = await confirm({
        title: t('dronedbSave.open.tooLargeTitle'),
        message: capacityMessage(over),
        confirmLabel: t('dronedbSave.open.openAnyway'),
        danger: false,
      })
      if (!openAnyway) return cancelled()
      show('reading')
    }

    const local = info.projectId ? projects.findDatasetProject(info.projectId) : null
    const closed = () => closedElsewhere(local.id, { name: local.name, confirm: asking(confirm) })
    if (local && !(await closed())) return cancelled()
    // Its files first: a revision without them would say that the local copy changed.
    const reached = local && (await reachProject(local.id, { choose: asking(choose) }))
    if (local && !reached) return cancelled()
    // The user goes on without the local copy, whose folder is gone.
    const abandoned = reached === 'dataset' ? local.id : null
    // Reaching it can finish an earlier replacement, which changes what the copy is of.
    const existing = local && !abandoned ? projects.findDatasetProject(info.projectId) : null
    if (existing) {
      // A copy whose files the browser cleared has nothing to keep.
      let action = 'replace'
      let changedAt = null
      if (await projects.hasProjectFiles(existing.id)) {
        const revision = await projects.refreshRevision(existing.id)
        const now = projects.findDatasetProject(info.projectId)
        changedAt = now.changedAt
        action = datasetOpenAction(now.dataset, revision, entry.hash)
      }
      if (action === 'ask') {
        openState.phase = null
        const answer = await choose({
          title: t('dronedbSave.open.localTitle'),
          message: t('dronedbSave.open.localMessage', {
            name: existing.name,
            local: dateText(changedAt),
            dataset: dateText(info.manifest.exportedAt),
          }),
          confirmLabel: t('dronedbSave.open.continueLocal'),
          altLabel: t('dronedbSave.open.replaceLocal'),
          danger: false,
        })
        if (!answer) return cancelled()
        action = answer === 'alt' ? 'replace' : 'open'
        // The question can stay for long, and another tab can open the project meanwhile.
        if (!(await closed())) return cancelled()
      }
      if (action === 'open') {
        const detail = existing.dataset?.limits?.detail ?? summary?.detail ?? null
        return await openLocal(existing.id, { ...limits, detail })
      }
      show('reading')
    }

    const references = info.dataset?.references ?? []
    const needed = info.expandedBytes + (await photoBytes(client, references, existing?.id, signal))
    const room = await storage()
    const fits = isFolderProject(existing) || !storageTooSmall(needed, room)
    const sizes = { size: fmtBytes(needed), free: fmtBytes(room.free) }
    const dirHandle = existing
      ? null
      : await chooseFolder({
          bytes: needed,
          message: t(fits ? 'dronedb.folder.projectMessage' : 'dronedb.folder.noRoom', sizes),
          fits,
          accept: (picked) => takesProjectFile(picked, { confirm: asking(confirm) }),
          confirm: asking(confirm),
        })
    if (!fits && !dirHandle)
      return refused(t('dronedbSave.open.noStorage', { needed: fmtBytes(needed), free: fmtBytes(room.free) }))

    log(`Downloading the project file "${path}" (${formatBytes(file.size)})`, 'info', 'Project')
    show('unpacking')
    // Off the list only now, so giving up before this keeps it. Nothing on the disk goes.
    if (abandoned) await projects.deleteProjectById(abandoned)
    const opened = await projects.importDatasetProject(file, {
      link: {
        org,
        ds,
        path,
        hash: entry.hash,
        size: file.size,
        savedAt: info.manifest.exportedAt,
        // A launch for a project names no detail: the project keeps its own.
        limits: { ...limits, detail: summary?.detail ?? null },
        limitsScope,
      },
      replace: !!existing,
      dirHandle,
      signal,
      onProgress: ({ done, total }) => Object.assign(openState, { done, total }),
      onLog: log,
    })
    const result = await showProject(opened.id)
    // What the first opening fills in is no change of the user's: the project is saved as
    // it stands now.
    if (result.ok) {
      await flushProjectWork()
      await projects.setDatasetLink(result.id, { savedRevision: await projects.refreshRevision(result.id) })
    }
    return result
  } catch (error) {
    if (isAbort(error) || error?.kind === 'cancelled') return cancelled()
    return refused(reasonOf(error))
  } finally {
    Object.assign(openState, { phase: null, waiting: false })
    opening = null
  }
}

// ── The referenced photos ─────────────────────────────────────────────────────

/**
 * Fetches the originals that the open project only refers to. What is missing is read
 * from the project itself, and a photo cut short stays in `storage`, beside the project,
 * so a download that stopped continues at the next open.
 */
export function createDatasetOriginals({ droneDb, projects, images, log, storage = pendingPhotos }) {
  const state = reactive({
    projectId: null,
    running: false,
    done: 0,
    total: 0,
    bytes: 0,
    totalBytes: 0,
    /** [{ name, path, reason: 'missing'|'changed'|'failed', message? }] */
    problems: [],
    error: '',
  })
  // Projects whose download the user stopped: not started again until they are left.
  const stopped = new Set()
  let queue = null
  let controller = null

  async function deliver(projectId, uuid) {
    const blob = await storage.file(projectId, uuid)
    if (projects.currentProjectId === projectId) await images.supplyOriginal(uuid, blob)
    else await projects.storeOriginal(projectId, uuid, blob)
    await storage.remove(projectId, uuid)
  }

  async function fetchMissing(projectId, { org, ds }, wanted, signal) {
    const client = createDatasetClient({ api: droneDb.api, org, ds })
    const entries = await client.entries(
      wanted.map((i) => i.datasetPath),
      { signal },
    )
    const files = []
    for (const image of wanted) {
      const path = image.datasetPath
      const entry = entries.get(path)
      if (entry?.hash !== image.hash) {
        state.problems.push({ name: image.name, path, reason: entry ? 'changed' : 'missing' })
        continue
      }
      files.push({
        id: path,
        url: downloadUrl(org, ds, path),
        size: entry.size,
        hash: entry.hash,
        sink: storage.sink(projectId, image.uuid),
        deliver: () => deliver(projectId, image.uuid),
      })
    }
    signal.throwIfAborted()
    queue = createDownloadQueue({ api: droneDb.api, files })
    queue.on('progress', (p) =>
      Object.assign(state, { done: p.doneFiles, total: p.totalFiles, bytes: p.loadedBytes, totalBytes: p.totalBytes }),
    )
    state.total = files.length
    const result = await queue.start()
    if (result.cancelled) return
    for (const { id, error } of result.failed) {
      const image = wanted.find((i) => i.datasetPath === id)
      state.problems.push({ name: image.name, path: id, reason: 'failed', message: error.message })
    }
    if (result.done.length)
      log(
        `Downloaded ${result.done.length.toLocaleString('en')} of ${wanted.length.toLocaleString('en')} photos from the dataset`,
        'success',
        'Images',
      )
  }

  function report() {
    const named = (reason) => state.problems.filter((p) => p.reason === reason).map((p) => p.path)
    for (const [reason, what] of [
      ['missing', 'no longer in the dataset'],
      ['changed', 'changed in the dataset'],
      ['failed', 'not downloaded'],
    ]) {
      const paths = named(reason)
      if (paths.length)
        log(
          `${paths.length.toLocaleString('en')} photos are ${what} and have no pixels here: ${paths.join(', ')}`,
          'warn',
          'Images',
        )
    }
  }

  /** Call when project `projectId` is open and its photos are restored. */
  async function run(projectId) {
    if (state.running || stopped.has(projectId)) return
    const link = projects.currentProject?.dataset
    if (projects.currentProjectId !== projectId || !link?.org || !link.ds) return
    const wanted = images.images.filter((i) => i.sourceMissing && i.datasetPath && i.hash)
    if (!wanted.length) return
    controller = new AbortController()
    Object.assign(state, { projectId, running: true, done: 0, total: wanted.length, bytes: 0, totalBytes: 0 })
    Object.assign(state, { problems: [], error: '' })
    try {
      await fetchMissing(projectId, link, wanted, controller.signal)
      report()
    } catch (error) {
      if (!isAbort(error) && error?.kind !== 'cancelled') {
        state.error = error?.message ?? String(error)
        log(`Getting the photos from the dataset failed: ${state.error}`, 'error', 'Images')
      }
    } finally {
      state.running = false
      queue = null
    }
  }

  function halt() {
    controller?.abort()
    queue?.cancel()
  }

  return {
    state,
    run,
    cancel() {
      if (!state.running) return
      stopped.add(state.projectId)
      log('Downloading photos cancelled: the rest is fetched at the next open', 'info', 'Images')
      halt()
    },
    /** Another project is shown, or none. */
    leave(projectId) {
      stopped.delete(projectId)
      if (state.projectId !== projectId) return
      halt()
      Object.assign(state, { projectId: null, problems: [], error: '' })
    },
    dismiss: () => Object.assign(state, { projectId: null, problems: [], error: '' }),
  }
}

let originals = null

export function useDatasetOriginals() {
  if (!originals) {
    const { log } = useLog()
    originals = createDatasetOriginals({
      droneDb: useDroneDb(),
      projects: useProjectsStore(),
      images: useImagesStore(),
      log,
    })
  }
  return originals
}
