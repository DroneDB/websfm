// How a local project stands against its project file in a dataset, and whose it is.
// Pure: plain records in, plain values out.
import { INTERNAL_DIR } from '../projectLayout.js'
import { DATASET_DOCUMENT_PATH } from './projectSummary.js'

export const PROJECT_STATES = Object.freeze({
  NOT_SAVED: 'notSaved',
  SAVED: 'saved',
  CHANGED: 'changed',
  CONFLICT: 'conflict',
})

/**
 * @param {{ savedHash?: string, savedRevision?: string, conflict?: boolean }|null|undefined} link
 *   the dataset link of a project's index entry
 * @param {string|null|undefined} revision the project's revision marker now (projectRevision)
 * @returns {'notSaved'|'saved'|'changed'|'conflict'}
 */
export function projectState(link, revision) {
  if (link?.conflict) return PROJECT_STATES.CONFLICT
  if (!link?.savedHash) return PROJECT_STATES.NOT_SAVED
  return revision === link.savedRevision ? PROJECT_STATES.SAVED : PROJECT_STATES.CHANGED
}

/**
 * What to do when a project file is opened and this browser already has the project.
 * @returns {'open'|'replace'|'ask'} open the local copy without a download, replace it
 *   without a question, or ask (the local copy has changes that are not in a dataset)
 */
export function datasetOpenAction(link, revision, entryHash) {
  if (projectState(link, revision) !== PROJECT_STATES.SAVED) return 'ask'
  return link.savedHash === entryHash ? 'open' : 'replace'
}

// ── Whose project ────────────────────────────────────────────────────────────
// All users of a browser profile share its storage, so each project of the list names
// its owner. `restrict` is the build that has users; without it everything is shown.

export function isOwnedBy(entry, userId, restrict) {
  return !restrict || (userId != null && entry?.userId === userId)
}

export class ProjectAccessError extends Error {
  constructor() {
    super('This project belongs to another user, or nobody is signed in')
    this.name = 'ProjectAccessError'
    this.code = 'not-owned'
  }
}

// What the project list keeps about a project for this browser only. It never goes
// into project.json, so it never travels in a project file or a copied folder.
const LOCAL_FIELDS = ['userId', 'projectId', 'dataset', 'revision', 'changedAt']

export function withoutLocalFields(record) {
  const out = { ...record }
  for (const key of LOCAL_FIELDS) delete out[key]
  return out
}

// ── Revision marker ──────────────────────────────────────────────────────────
// Changes with the content of a project only. lastModified does not serve: opening a
// project moves it, and so does every save of an unchanged document.

/** Folders whose content is no change of the project: photos never change once added
 *  (the list of them is in project.json), the rest is made again from other files. */
export const REVISION_SKIP_DIRS = ['images', 'images-derived', 'depthmaps', 'lod', 'runs']

export function isRevisionPath(relPath) {
  const top = relPath.split('/')[0]
  if (REVISION_SKIP_DIRS.includes(top) && relPath !== top) return false
  return relPath !== 'preview.jpg' && relPath !== DATASET_DOCUMENT_PATH && !relPath.startsWith(`${INTERNAL_DIR}/log`)
}

// JSON with sorted keys, without what says nothing: null and empty lists.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] != null && !(Array.isArray(value[k]) && !value[k].length))
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

// The user's content of project.json. Left out: dates, version stamps and what opening
// a project fills in or works out again (restore defaults, depth previews that a project
// file may not carry, pyramid indexes, timings, collapsed groups).
function projectContent(doc) {
  return {
    name: doc.name,
    sceneType: doc.sceneType,
    crs: doc.crs,
    detectRun: doc.detectRun,
    imageGroups: (doc.imageGroups ?? []).map(({ id, name }) => ({ id, name })),
    images: (doc.images ?? []).map((image) => {
      const { hasDepth: _depth, pyramidIndex: _pyramid, kpMs: _ms, ...rest } = image
      // The defaults a restored record gets (stores/useImagesStore.js restoreImages).
      if (rest.detector === 'sift') delete rest.detector
      if (rest.descDim === 128) delete rest.descDim
      return rest
    }),
  }
}

function documentText(relPath, text) {
  try {
    const doc = JSON.parse(text)
    return canonicalJson(relPath === 'project.json' ? projectContent(doc) : doc)
  } catch {
    return text
  }
}

/**
 * The revision marker of a project's files. A JSON document counts by its content, any
 * other file by size and write time. The generation files of a binary document are not
 * to be passed: the document names them.
 *
 * @param {{ relPath: string, size: number, lastModified: number, text?: string|null }[]} files
 *   `text` the content of a .json file
 * @returns {Promise<{ revision: string, changedAt: string|null }>} `revision` hex SHA-256;
 *   `changedAt` when the newest of these files was written: the time of the last change, for
 *   a marker that is another one than before
 */
export async function revisionOf(files) {
  const counted = files.filter((f) => isRevisionPath(f.relPath))
  const lines = counted
    .map((f) =>
      f.text != null
        ? `${f.relPath}\t${documentText(f.relPath, f.text)}`
        : `${f.relPath}\t${f.size}\t${f.lastModified}`,
    )
    .sort()
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('\n')))
  const newest = counted.reduce((latest, f) => Math.max(latest, f.lastModified ?? 0), 0)
  return {
    revision: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''),
    changedAt: newest ? new Date(newest).toISOString() : null,
  }
}

/**
 * Put the marker in a project's index entry, and with a new one the time of the change. The
 * time stays while the marker does: a document saved again as it was is no change.
 * @returns {boolean} whether the entry changed
 */
export function noteRevision(entry, { revision, changedAt }) {
  if (entry.revision === revision && entry.changedAt) return false
  Object.assign(entry, { revision, changedAt })
  return true
}
