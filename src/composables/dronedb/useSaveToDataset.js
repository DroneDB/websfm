// "Save to DroneDB": the project as one .websfm file into the dataset it belongs to,
// optionally with its GCP marks as gcp_list.txt beside it.
//
// What keeps a save from destroying another one is the hash the commit expects. A project
// that was saved or opened before replaces its file only while that file is still the one
// it knows; any other file that is there is replaced only when the user says so, and only
// the one that was there when they said it.
import { reactive } from 'vue'
import { formatBytes } from '../../core/formatBytes.js'
import { writeGcpList, GcpListError } from '../../core/io/gcpListWriter.js'
import { baseName } from '../../core/dronedb/paths.js'
import { hubFolderLink } from '../../core/dronedb/urls.js'
import {
  GCP_LIST_NAME,
  defaultSaveTarget,
  freeName,
  hasGcpMarks,
  joinPath,
  savePath,
} from '../../core/dronedb/saveTarget.js'
import { isAbort } from '../../utils/dronedb/errors.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { useImagesStore } from '../../stores/useImagesStore.js'
import { useGcpsStore } from '../../stores/useGcpsStore.js'
import { useLog } from '../useLog.js'
import { useDroneDb } from './useDroneDb.js'
import { flushProjectWork } from './flushProjectWork.js'
import { uploadReasonText } from './useUploadTexts.js'
import { t } from '../useI18n.js'

const PROJECT = 'project'
const GCP = 'gcp'
// After a commit without an answer these can be the trace of that commit itself.
const PERHAPS_OURS = new Set(['changed', 'exists', 'notFound'])

const newItem = (kind, path) => ({
  kind,
  path,
  // Whether what to do about a file of that name is settled, and the entry it replaces.
  decided: false,
  before: null,
  overwrite: false,
  expectedHash: null,
  upload: null,
  plan: null,
  // The answer of the commit: from then on the file is in the dataset, and only what
  // follows from it is left to do.
  committed: null,
  bytes: 0,
  sent: 0,
  state: 'waiting',
  reason: '',
  done: false,
})

/**
 * The state of one "Save to DroneDB" dialog and what its buttons do.
 *
 * `phase`: 'measuring' | 'form' | 'question' (files are there: replace or new name) |
 * 'uploading' | 'missing' (the project's file is gone) | 'conflict' | 'unconfirmed' (the
 * answer of the commit was lost, and the file looks like this save) | 'done' | 'failed' |
 * 'noDataset'
 */
export function createSaveToDataset({ droneDb, projects, images, gcps, flush = flushProjectWork, log }) {
  const state = reactive({
    phase: 'measuring',
    folder: '',
    name: '',
    gcpName: GCP_LIST_NAME,
    includeDepthmaps: false,
    writeGcp: false,
    /** { withDepthmaps, withoutDepthmaps } bytes */
    sizes: null,
    /** createDatasetClient().freeQuota */
    quota: null,
    /** null without marks, { points, marks, unassigned } or { refused, photos } */
    gcp: null,
    /** A message key about the form, e.g. 'nameTaken'. */
    problem: '',
    error: '',
    /** The paths the question is about. */
    existing: [],
    rows: [],
    running: false,
    /** { done, total } files read while the project file is put together, else null. */
    preparing: null,
    /** { path, link } once the project file is in the dataset. */
    saved: null,
  })
  let job = null
  let controller = null

  const project = () => projects.currentProject
  const link = () => project()?.dataset ?? null
  const client = () => droneDb.datasetClient()

  function buildGcpList() {
    const crs = projects.currentCrs
    return writeGcpList({ gcps: gcps.gcps, images: images.images, crs, def: project().crsDefs?.[crs] ?? null })
  }

  function gcpOffer() {
    if (!hasGcpMarks(gcps.gcps)) return null
    try {
      const { points, marks, unassigned } = buildGcpList()
      return marks ? { points, marks, unassigned } : null
    } catch (error) {
      if (!(error instanceof GcpListError)) throw error
      const photos = error.photos.flatMap((d) => d.photos.map((p) => p.datasetPath ?? p.name))
      return { refused: error.code, photos }
    }
  }

  // A referenced photo must still be in the dataset as it was; one that is not goes
  // into the file.
  async function plan(path) {
    const { org, ds } = link()
    const paths = images.images.map((i) => i.datasetPath).filter(Boolean)
    const entries = await client().entries(paths)
    return projects.planDatasetSave(projects.currentProjectId, {
      location: { org, ds, path },
      datasetHashes: new Map([...entries].map(([p, entry]) => [p, entry.hash])),
      onLog: log,
    })
  }

  async function namesIn(folder) {
    return (await client().list(folder)).map((e) => baseName(e.path))
  }

  function fail(error) {
    state.phase = 'failed'
    state.error = error?.message ?? String(error)
    log(`Saving to DroneDB failed: ${state.error}`, 'error', 'Project')
  }

  async function open() {
    const at = link()
    if (!at?.org || !at.ds) {
      state.phase = 'noDataset'
      return
    }
    Object.assign(state, defaultSaveTarget(projects.currentProjectName, at))
    state.phase = 'measuring'
    try {
      // Replacing is not possible after a conflict.
      if (at.conflict) state.name = freeName(state.name, await namesIn(state.folder))
      await flush()
      state.sizes = (await plan(savePath(state.folder, state.name).path)).sizes
      state.gcp = gcpOffer()
      // Unknown when it cannot be asked: the server still says when there is no room.
      state.quota = await client()
        .freeQuota(droneDb.userId.value)
        .catch(() => ({ known: false }))
      state.phase = 'form'
    } catch (error) {
      fail(error)
    }
  }

  function setFolder(folder) {
    state.folder = folder
    state.gcpName = GCP_LIST_NAME
    state.problem = ''
  }

  function setName(name) {
    state.name = name
    state.problem = ''
  }

  // ── The upload ──────────────────────────────────────────────────────────────

  function showRows() {
    state.rows = job.items.map((item) => ({
      id: item.kind,
      label: baseName(item.path),
      bytes: item.bytes,
      sent: item.sent,
      state: item.state,
      reason: item.reason,
    }))
  }

  function update(item, patch) {
    Object.assign(item, patch)
    showRows()
  }

  async function prepare(item) {
    const { org, ds } = job
    let source
    let verify
    if (item.kind === PROJECT) {
      item.plan = await plan(item.path)
      const built = await item.plan.open({
        includeDepthmaps: state.includeDepthmaps,
        signal: controller.signal,
        onProgress: ({ done, total }) => (state.preparing = { done, total }),
      })
      state.preparing = null
      source = built.blob
      verify = built.check
    } else source = new Blob([buildGcpList().text], { type: 'text/plain' })
    item.bytes = source.size
    item.sent = 0
    item.upload = droneDb.uploader.upload({
      org,
      ds,
      path: item.path,
      source,
      overwrite: item.overwrite,
      expectedHash: item.expectedHash,
      verify,
      onProgress: ({ sent }) => update(item, { sent }),
    })
  }

  async function conflict() {
    await projects.markConflict(job.id)
    log('The project file in the dataset was changed by someone else: nothing was written', 'warn', 'Project')
    state.phase = 'conflict'
  }

  // Ask about the files that are there and not decided yet, else send.
  async function proceed() {
    const existing = []
    for (const item of job.items) {
      if (item.done || item.decided) continue
      if (!(await client().entry(item.path))) Object.assign(item, { decided: true, before: null })
      else if (item.kind === PROJECT && link().conflict) return refuseTakenName()
      else existing.push(item.path)
    }
    if (existing.length) return ask(existing)
    return send()
  }

  function ask(paths) {
    state.existing = paths
    state.phase = 'question'
  }

  function reasonText(result) {
    // What happened to the source is this browser's to explain.
    if (result.reason === 'sourceChanged') return result.cause?.message ?? result.message
    if (result.reason === 'sourceUnreadable') return t('dronedbSave.unreadable', { message: result.message })
    return uploadReasonText(result)
  }

  // Whether the file that is there looks like the one whose commit got no answer. Its
  // hash is not ours to claim: the project is never marked saved on this.
  async function probablyWritten(item) {
    const entry = await client().entry(item.path)
    if (entry?.size !== item.bytes) return false
    return !item.before || Date.parse(entry.mtime) > Date.parse(item.before.mtime)
  }

  function refuseTakenName() {
    state.problem = 'nameTaken'
    state.phase = 'form'
  }

  // The project file is in the dataset: what follows is remembered even if the rest fails.
  async function projectSaved(item) {
    const { id, org, ds, folder } = job
    const hash = item.committed.hash ?? (await client().entry(item.path))?.hash
    await projects.markSaved(id, { hash, revision: item.plan.revision, org, ds, path: item.path, size: item.bytes })
    state.saved = { path: item.path, link: hubFolderLink(org, ds, folder) }
    log(
      `Project saved to DroneDB as "${item.path}" (${formatBytes(item.bytes)}) in ` +
        `${((performance.now() - job.started) / 1000).toFixed(1)} s`,
      'success',
      'Project',
    )
  }

  // → whether the upload goes on: once more by itself, then the user sees it.
  function startAgain(item) {
    if (item.kind !== PROJECT || job.restarted) return false
    job.restarted = true
    log('A file of the project changed during the upload: starting again', 'warn', 'Project')
    update(item, { upload: null, sent: 0, state: 'waiting' })
    return true
  }

  async function refused(item, result) {
    const reason = reasonText(result)
    update(item, { state: 'failed', reason, sent: 0 })
    // An upload that can continue keeps what the server has; any other is over.
    if (!result.retryable) item.upload = null
    if (result.reason === 'cancelled') {
      if (result.outcomeUnknown) log('Cancelled: the file may have been written all the same', 'warn', 'Project')
      else log('Saving to DroneDB cancelled', 'info', 'Project')
      // With the project file written there is something to show.
      state.phase = state.saved ? 'failed' : 'form'
      return
    }
    const lost = result.outcomeUnknown && PERHAPS_OURS.has(result.reason)
    if (item.kind === PROJECT && lost && (await probablyWritten(item))) {
      state.saved = { path: item.path, link: hubFolderLink(job.org, job.ds, job.folder) }
      state.phase = 'unconfirmed'
      log(`The save of "${item.path}" got no answer and probably completed`, 'warn', 'Project')
      return
    }
    if (result.reason === 'changed') {
      if (item.kind === PROJECT) return conflict()
      item.decided = false
      return proceed()
    }
    if (result.reason === 'exists') {
      item.decided = false
      if (item.kind === PROJECT && link().conflict) return refuseTakenName()
      return ask([item.path])
    }
    state.phase = 'failed'
    state.error = reason
    log(`Saving "${item.path}" to DroneDB failed: ${result.message || reason}`, 'error', 'Project')
  }

  async function send() {
    state.phase = 'uploading'
    state.error = ''
    await flush()
    showRows()
    for (const item of job.items) {
      if (item.done) continue
      if (!item.committed) {
        let result
        try {
          // Everything is made before the first byte of the first file goes.
          for (const other of job.items) if (!other.done && !other.upload) await prepare(other)
          update(item, { state: 'sending', reason: '' })
          result = await item.upload.run({ signal: controller.signal })
        } catch (error) {
          if (error?.code === 'changed') result = { ok: false, reason: 'sourceChanged', message: error.message }
          else throw error
        }
        if (!result.ok && result.reason === 'sourceChanged' && startAgain(item)) return send()
        if (!result.ok) return refused(item, result)
        update(item, { committed: result.entry ?? {}, upload: null, sent: item.bytes })
      }
      if (item.kind === PROJECT) await projectSaved(item)
      update(item, { done: true, state: 'done', reason: '' })
    }
    state.phase = 'done'
  }

  // One action at a time, each with its own cancel.
  async function run(action) {
    if (state.running) return
    state.running = true
    controller = new AbortController()
    try {
      await action()
    } catch (error) {
      if (isAbort(error) || error?.kind === 'cancelled') state.phase = state.saved ? 'failed' : 'form'
      else {
        if (job) for (const item of job.items) if (item.state === 'sending') update(item, { state: 'failed' })
        fail(error)
      }
    } finally {
      state.running = false
      state.preparing = null
    }
  }

  // The chunks of uploads that are given up are removed from the server.
  async function discard() {
    const uploads = job?.items.filter((i) => !i.done && i.upload) ?? []
    for (const item of uploads) {
      await item.upload.discard()
      item.upload = null
    }
  }

  async function start() {
    const target = savePath(state.folder, state.name)
    const at = link()
    if (!target) {
      state.problem = 'invalidName'
      return
    }
    const linked = !!at.savedHash && at.path === target.path
    if (linked && at.conflict) return refuseTakenName()
    await discard()
    Object.assign(state, { problem: '', error: '', saved: null, existing: [], rows: [] })
    const item = newItem(PROJECT, target.path)
    job = {
      id: projects.currentProjectId,
      org: at.org,
      ds: at.ds,
      folder: target.folder,
      items: [item],
      restarted: false,
      started: performance.now(),
    }
    if (state.writeGcp && state.gcp?.marks) job.items.push(newItem(GCP, joinPath(target.folder, state.gcpName)))
    if (linked) {
      const entry = await client().entry(target.path)
      if (!entry) {
        state.phase = 'missing'
        return
      }
      if (entry.hash !== at.savedHash) return conflict()
      Object.assign(item, { decided: true, before: entry, overwrite: true, expectedHash: at.savedHash })
    }
    return proceed()
  }

  const save = () => run(start)

  /** The project's file is gone from the dataset: write it again, replacing nothing. */
  const saveMissing = () =>
    run(async () => {
      job.items[0].decided = true
      await proceed()
    })

  /** Replace what the question named: the files that are there now, and no later ones. */
  const replace = () =>
    run(async () => {
      for (const item of job.items.filter((i) => state.existing.includes(i.path))) {
        const entry = await client().entry(item.path)
        const replaced = { overwrite: !!entry, expectedHash: entry?.hash ?? null }
        Object.assign(item, { decided: true, before: entry, upload: null, ...replaced })
      }
      await proceed()
    })

  /** Back to the form with names that are free, or on with one when only the GCP list is left. */
  const newName = () =>
    run(async () => {
      const taken = await namesIn(job?.folder ?? state.folder)
      const projectAsked = state.existing.includes(job.items[0].path)
      const gcp = job.items.find((i) => i.kind === GCP)
      if (gcp && state.existing.includes(gcp.path)) state.gcpName = freeName(state.gcpName, taken)
      if (projectAsked) state.name = freeName(state.name, taken)
      if (!job.items[0].done) {
        state.phase = 'form'
        return
      }
      Object.assign(gcp, { path: joinPath(job.folder, state.gcpName), decided: false, upload: null })
      await proceed()
    })

  /** After a conflict the project goes to a new file. */
  const useNewName = () =>
    run(async () => {
      await discard()
      state.name = freeName(state.name, await namesIn(state.folder))
      state.rows = []
      state.phase = 'form'
    })

  /** Send what did not arrive: an upload that can continue does, else it starts over. A
   *  file that did arrive is not sent again when what follows it failed. */
  function retryFailed() {
    const item = job?.items.find((i) => !i.done)
    if (!item) return state.saved ? undefined : save()
    if (item.upload || item.committed) return run(send)
    if (item.kind === PROJECT) return save()
    return run(async () => {
      item.decided = false
      await proceed()
    })
  }

  function cancel() {
    if (state.running) controller.abort()
  }

  /** The dialog goes away: not while it uploads. */
  async function close() {
    if (state.running) return false
    await discard()
    job = null
    return true
  }

  return {
    state,
    open,
    setFolder,
    setName,
    save,
    saveMissing,
    replace,
    newName,
    useNewName,
    retryFailed,
    cancel,
    close,
    continueSession: () => droneDb.session.continue(),
  }
}

export function useSaveToDataset() {
  const { log } = useLog()
  return createSaveToDataset({
    droneDb: useDroneDb(),
    projects: useProjectsStore(),
    images: useImagesStore(),
    gcps: useGcpsStore(),
    log,
  })
}
