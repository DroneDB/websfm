// The projects store's actions for a project that is kept in a DroneDB dataset: the
// link of its index entry to the project file there, saving (planned here, uploaded by
// the caller), opening such a file, and putting downloaded originals in place.
import * as opfs from '../utils/opfs.js'
import { projectRoots } from '../utils/opfs/base.js'
import { finishStagedProject, stageProject, writeProjectSource } from '../utils/opfs/projects.js'
import { planProjectArchive, projectRevision, readProjectFileInfo, importProjectArchive } from '../utils/projectFile.js'
import { flushPersistence, discardPersistenceFailure } from '../utils/persistence.js'
import { acquireProjectLease } from '../utils/projectLease.js'
import { saveProjectHandle, deleteProjectHandle } from '../utils/handleStore.js'
import { ProjectFileError, importedProjectName } from '../core/io/projectArchive.js'
import { STORAGE_FOLDER, isFolderProject } from '../core/io/folderProject.js'
import { RECONSTRUCTION_DIR, RECONSTRUCTION_DOCUMENT } from '../core/projectLayout.js'
import { mainSparseOf } from '../core/products/productSet.js'
import { basename } from '../core/io/nameMatch.js'
import { imageFileSize } from '../core/io/imageDuplicates.js'
import { DATASET_DOCUMENT_PATH, isSafeDatasetPath, isSafeId, projectDetail } from '../core/dronedb/projectSummary.js'
import { noteRevision, projectState, withoutLocalFields } from '../core/dronedb/projectState.js'
import { DIALOGS_PATH } from '../core/projectLayout.js'
import { readLastSettings } from '../core/earlierDefaults.js'
import { msg, userError } from '../core/i18n/msg.js'
import { version as appVersion } from '../../package.json'

// Only what is given: an omitted field keeps its value in the link.
const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined))

/** What a new project made from one of a dataset takes of its link: the same dataset,
 *  where it is saved as a new file. */
export const linkForNewProject = ({ org, ds, limits, limitsScope = null }) => ({ org, ds, limits, limitsScope })

export function createDatasetProjects({
  projects,
  visibleProjects,
  currentProjectId,
  persistenceAvailable,
  projectEntry,
  assertOwned,
  ownerFields,
  syncIndex,
  saveIndex,
  openPlan,
  holdSaves,
  endSwitch,
  leasedId,
}) {
  // ── The link ────────────────────────────────────────────────────────────────
  // entry.dataset = { org, ds, path, savedHash, savedRevision, savedAt, size, limits,
  // conflict }: where the project file is, and what was in it when it was last written
  // or opened. entry.revision is the marker of the project as it is, and entry.changedAt
  // when that came to be (refreshRevision).

  /** The local copy of project `projectId` that the signed-in user owns, or null. */
  function findDatasetProject(projectId) {
    return visibleProjects.value.find((p) => (p.projectId ?? p.id) === projectId) ?? null
  }

  /** Not saved / saved / changed / conflict, as of the last refreshRevision. */
  function stateOf(id) {
    const entry = projectEntry(id)
    return projectState(entry?.dataset, entry?.revision)
  }

  /** Set where the project belongs (org, ds, path of its file) and its launch limits. */
  async function setDatasetLink(id, patch) {
    assertOwned(id)
    return writeLink(id, patch)
  }

  async function writeLink(id, patch) {
    const entry = projectEntry(id)
    if (!entry) return false
    entry.dataset = { ...entry.dataset, ...defined(patch) }
    await saveIndex()
    return true
  }

  /**
   * Whether the files of a project are within reach of this tab. The folder of a folder
   * project is registered for each tab (openPlan), and may have gone from the disk since.
   */
  async function hasProjectFiles(id) {
    if (isFolderProject(projectEntry(id)) && !projectRoots.has(id)) return false
    return !!(await opfs.getProjectFile(id, 'project.json'))
  }

  /** Work out the revision marker again, after writes have landed. → the marker */
  async function refreshRevision(id) {
    assertOwned(id)
    return updateRevision(id)
  }

  async function updateRevision(id) {
    // Without its files a project has the marker of an empty one: kept, that would say
    // that the project changed.
    if (!(await hasProjectFiles(id)))
      throw userError(msg(isFolderProject(projectEntry(id)) ? 'error.folder.connectFirst' : 'toast.noProjectJson'))
    const now = await projectRevision(id)
    const entry = projectEntry(id)
    if (entry && noteRevision(entry, now)) await saveIndex()
    return now.revision
  }

  /**
   * The project file was written. `hash` is the hash of its dataset entry, `revision`
   * that of the plan it was written from: a change made during the upload then shows.
   *
   * It is kept whoever is signed in when the server answers: the owner started the save
   * (planDatasetSave), and a project that forgets what it wrote takes its own file for
   * the work of someone else at the next save.
   */
  async function markSaved(id, { hash, revision, org, ds, path, size, savedAt = new Date().toISOString() }) {
    if (!hash || !revision) throw new Error('markSaved needs the entry hash and the revision of the saved plan')
    // First, because reading the files of a large project takes a while, and the page may
    // be closed in it.
    const saved = { org, ds, path, size, savedAt, savedHash: hash, savedRevision: revision, conflict: false }
    if (!(await writeLink(id, saved))) return false
    await updateRevision(id)
    return true
  }

  /** The commit was refused: the file in the dataset is not the one this copy knows. */
  const markConflict = (id) => setDatasetLink(id, { conflict: true })

  // ── Save ────────────────────────────────────────────────────────────────────
  // Pending writes of the other stores must have landed first (the caller's part, as
  // for an export). See planProjectArchive for what comes back.

  const jsonOf = (id, path) =>
    opfs
      .getProjectFile(id, path)
      .then(async (file) => file && JSON.parse(await file.text()))
      .catch(() => null)

  // The detail to state for the project, from its files as they are now.
  async function detailOf(id, placed) {
    const [data, index, dialogs] = await Promise.all([
      opfs.readProject(id),
      opfs.loadDepthIndex(id),
      jsonOf(id, DIALOGS_PATH),
    ])
    const settings = readLastSettings(dialogs)['depth-maps']
    // A run that left the detail to WebSfM: the one it kept.
    return projectDetail(data?.images, { maps: index?.maps, settings }, placed) ?? data?.depthDetail?.detail
  }

  // The photos of the saved main sparse model, null without one.
  async function placedOf(id) {
    const model = await jsonOf(id, `${RECONSTRUCTION_DIR}/${RECONSTRUCTION_DOCUMENT}`)
    return mainSparseOf(model?.clouds ?? [], model?.mainSparseId)?.cameras?.map((c) => c.uuid) ?? null
  }

  async function planDatasetSave(id, { location, detail, datasetHashes, onLog } = {}) {
    assertOwned(id)
    await finishPendingImport(id)
    await flushPersistence()
    const project = projectEntry(id)
    if (!project) throw new Error('project not found')
    const placed = await placedOf(id)
    return planProjectArchive({
      projectId: id,
      project,
      appVersion,
      location: location ?? project.dataset,
      detail: detail ?? (await detailOf(id, placed)) ?? project.dataset?.limits?.detail,
      placed,
      datasetHashes,
      onLog,
    })
  }

  // ── Open ────────────────────────────────────────────────────────────────────

  // Put a committed unpack in place, if one is waiting (utils/opfs/projects.js).
  function finishPendingImport(id) {
    return finishStagedProject(id, async (patch) => {
      const known = projectEntry(patch.id)
      if (known) Object.assign(known, patch)
      else projects.value.push(patch)
      const now = await projectRevision(patch.id)
      const entry = projectEntry(patch.id)
      noteRevision(entry, now)
      entry.dataset = { ...patch.dataset, savedRevision: now.revision }
      await saveIndex()
    })
  }

  // The references of the unpacked project: the records get their dataset path and
  // hash, and → { references (originals to download), keep (local ones that stay) }.
  async function resolveReferences({ data, dataset, staged, localId, replacing }) {
    const before = replacing ? await opfs.readProject(localId) : null
    const local = new Map((before?.images ?? []).map((r) => [r.uuid, r]))
    const wanted = new Map((dataset?.references ?? []).map((r) => [r.uuid, r]))
    const references = []
    const keep = []
    const images = []
    for (const record of data.images ?? []) {
      const ref = wanted.get(record.uuid)
      if (!ref || (await staged.read(`images/${ref.uuid}`))) {
        images.push(record)
        continue
      }
      images.push({
        ...record,
        originalName: record.originalName ?? basename(ref.path),
        datasetPath: ref.path,
        hash: ref.hash,
      })
      const old = local.get(ref.uuid)
      const file = old?.hash === ref.hash ? await opfs.getProjectFile(localId, `images/${ref.uuid}`) : null
      if (file && (imageFileSize(old) ?? file.size) === file.size) keep.push(`images/${ref.uuid}`)
      else references.push(ref)
    }
    return { images, references, keep }
  }

  /**
   * Open a project file of a dataset into a local project. `file` is a Blob or a source
   * read in ranges (readProjectFileInfo); `link` is where the user opened it from:
   * { org, ds, path, hash, size?, savedAt?, limits? }. It replaces what the file says.
   *
   * The project keeps the ID of the file (`keepId`). When this user has that project
   * here already, `replace` must be set ('exists' otherwise, see datasetOpenAction),
   * and a failed or cancelled replacement leaves the local copy as it was.
   *
   * → { id, projectId, replaced, references: [{ uuid, path, hash }] }: the originals
   * to download (storeOriginal, or the images store's supplyOriginal when the project
   * is open). Replacing the open project holds its saves: open it again afterwards.
   */
  async function importDatasetProject(
    file,
    { link, replace = false, keepId = true, dirHandle = null, onProgress = null, onLog = null, signal = null } = {},
  ) {
    if (!persistenceAvailable.value) throw new Error('browser storage is unavailable — cannot open a project')
    const owner = ownerFields()
    if (!link?.org || !link.ds || !link.hash || !isSafeDatasetPath(link.path))
      throw new ProjectFileError('invalid', 'the dataset link needs an organization, a dataset, a path and a hash')
    const info = await readProjectFileInfo(file)
    await syncIndex()
    const projectId = (keepId && info.projectId) || crypto.randomUUID()
    const existing = findDatasetProject(projectId)
    if (existing && !replace) throw new ProjectFileError('exists', 'this project is in this browser already')
    // The ID names the project's folder; another user's copy keeps it, this one gets its own.
    const localId = existing?.id ?? (projectEntry(projectId) ? crypto.randomUUID() : projectId)

    const temporaryLease = leasedId() === localId ? null : await acquireProjectLease(localId)
    const open = localId === currentProjectId.value
    let staged = null
    let committed = false
    let folderWasEmpty = false
    // Never leave half a new project behind; a local copy was not touched.
    const discard = async () => {
      if (existing) return staged?.discard()
      // It may be on the list already, when saving the list was what failed.
      projects.value = projects.value.filter((p) => p.id !== localId)
      discardPersistenceFailure('project-index')
      if (dirHandle) {
        await staged?.discard()
        opfs.clearProjectRoot(localId)
        await deleteProjectHandle(localId).catch(() => {})
        if (folderWasEmpty) await opfs.clearDirectory(dirHandle).catch(() => {})
      } else await opfs.deleteProject(localId).catch(() => {})
    }
    try {
      if (open) {
        await flushPersistence()
        holdSaves()
      }
      if (existing) {
        if ((await openPlan(localId)).action !== 'open') throw userError(msg('error.folder.connectFirst'))
      } else if (dirHandle) {
        folderWasEmpty = await opfs.dirIsEmpty(dirHandle)
        opfs.setProjectRoot(localId, dirHandle)
      } else await opfs.deleteProject(localId) // what an unpack that never finished left
      staged = await stageProject(localId)
      await importProjectArchive({
        file,
        projectId: localId,
        onProgress,
        onLog,
        signal,
        writeEntry: (relPath, data) =>
          staged.write(relPath, data, { signal }).catch((err) => {
            // The unpack is given up: it is not an unsaved change of the project.
            discardPersistenceFailure(`writeFileAt:${relPath}`)
            throw err
          }),
        skipEntry: (relPath) => relPath === DATASET_DOCUMENT_PATH,
      })
      const data = JSON.parse(await (await staged.read('project.json')).text())
      const { images, references, keep } = await resolveReferences({
        data,
        dataset: info.dataset,
        staged,
        localId,
        replacing: !!existing,
      })
      const now = new Date().toISOString()
      const name = importedProjectName(
        info.manifest.project?.name || data.name || 'Imported project',
        visibleProjects.value.filter((p) => p.id !== localId).map((p) => p.name),
      )
      const patch = {
        id: localId,
        name,
        sceneType: data.sceneType || 'aerial',
        crs: data.crs ?? null,
        createdAt: data.createdAt || now,
        lastModified: now,
        createdWithVersion: data.createdWithVersion || null,
        ...(localId !== projectId ? { projectId } : {}),
        ...(existing ? {} : owner),
        ...(!existing && dirHandle ? { storage: STORAGE_FOLDER, folderName: dirHandle.name } : {}),
        dataset: {
          org: link.org,
          ds: link.ds,
          path: link.path,
          savedHash: link.hash,
          savedAt: link.savedAt ?? now,
          size: link.size ?? file.size,
          limits: link.limits ?? existing?.dataset?.limits ?? null,
          limitsScope: (link.limits ? link.limitsScope : existing?.dataset?.limitsScope) ?? null,
          conflict: false,
        },
      }
      const home = existing ?? patch
      await staged.write(
        'project.json',
        new Blob([
          JSON.stringify({
            ...withoutLocalFields(data),
            ...withoutLocalFields(patch),
            ...(isFolderProject(home) ? { storage: home.storage, folderName: home.folderName } : {}),
            images,
          }),
        ]),
      )
      if (!existing && dirHandle) await saveProjectHandle(localId, dirHandle)
      // openPlan looks for a replacement to finish only on a project linked to a dataset.
      if (existing && !existing.dataset) await setDatasetLink(localId, { org: link.org, ds: link.ds, path: link.path })
      signal?.throwIfAborted()
      await staged.commit({ replace: !!existing, keep, later: references.map((r) => `images/${r.uuid}`), patch })
      committed = true
      await finishPendingImport(localId)
      return { id: localId, projectId, replaced: !!existing, references }
    } catch (error) {
      // A committed replacement is kept, and finished at the next open: until then the
      // open project stays without saves, which would write into half of each.
      if (!(committed && existing)) {
        await discard()
        if (open) endSwitch()
      }
      throw error
    } finally {
      temporaryLease?.()
    }
  }

  /** Put the downloaded original of a referenced photo into project `id`. */
  async function storeOriginal(id, uuid, blob, { signal = null } = {}) {
    assertOwned(id)
    if (!isSafeId(uuid)) throw new ProjectFileError('invalid', `unsafe photo ID "${uuid}"`)
    if ((await openPlan(id)).action !== 'open') throw userError(msg('error.folder.connectFirst'))
    await writeProjectSource(id, `images/${uuid}`, blob, { signal })
  }

  return {
    findDatasetProject,
    stateOf,
    setDatasetLink,
    hasProjectFiles,
    refreshRevision,
    markSaved,
    markConflict,
    planDatasetSave,
    importDatasetProject,
    storeOriginal,
    finishPendingImport,
  }
}
