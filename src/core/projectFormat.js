// The saved-project format version, written into project.json as `formatVersion`.
// One number for the whole project (project.json, reconstruction.json, matches,
// products …), checked when a project is opened or imported from a .websfm file.
//
// This fork has a range of its own, from 1000, so upstream WebSfM refuses its projects as
// newer and it refuses upstream's. Until the first public release it opens the current
// format only: a change raises PROJECT_FORMAT_VERSION and nothing else, with no migration
// and no reader of the older layout. From that release on, PROJECT_FORMAT_MIN is the
// release's format, and a later change adds its step to FORMAT_MIGRATIONS
// (core/formatMigrations.js), which opening an older project runs first
// (utils/opfs/formatMigration.js). The rules: docs/project-format.md.
//
// project.json also names the newest WebSfM version that opened it (`newestAppVersion`,
// stamped on opening, so it covers every document that version may have written). An
// older version does not open it, even in the same format: it writes its documents from
// what it knows, so saving would drop what the newer version added. That happens with
// the pinned copies of old releases (core/appVersion.js), which share the projects.
import { isNewerVersion } from './appVersion.js'
import { msg } from './i18n/msg.js'

export const PROJECT_FORMAT_VERSION = 1001
// 1000 opens too: it differs in that its dense clouds are flat files, which this version
// reads and then stores in an octree.
export const PROJECT_FORMAT_MIN = 1000

/** The format a project.json was saved in; one without the field is upstream's first. */
export function projectFormatOf(data) {
  const v = Number(data?.formatVersion ?? 1)
  return Number.isInteger(v) && v >= 1 ? v : null
}

/** Whether project.json is of a format this version neither opens nor may write to. */
export function isOtherFormat(data) {
  const v = projectFormatOf(data)
  return v == null || v < PROJECT_FORMAT_MIN || v > PROJECT_FORMAT_VERSION
}

/**
 * Why this version cannot open a project, as a message (core/i18n/msg.js), or null when
 * it can. A project of another format is `projectFormat.unknown`.
 * @param {object} data project.json
 * @param {{ appVersion?: string, pinned?: boolean }} [app] this WebSfM's version, and
 *   whether it is a pinned copy (/v/<version>/) rather than the newest one
 * @returns {{ key: string, params?: object }|null}
 */
export function projectFormatProblem(data, { appVersion, pinned = false } = {}) {
  if (isOtherFormat(data)) return msg('projectFormat.unknown', { format: String(data?.formatVersion ?? 1) })
  const newest = data?.newestAppVersion
  if (appVersion && typeof newest === 'string' && isNewerVersion(newest, appVersion))
    return msg(pinned ? 'projectFormat.newerAppPinned' : 'projectFormat.newerApp', { newest, current: appVersion })
  return null
}

/**
 * project.json with this version stamped as the newest that opened it, or null when it
 * already names this version or a newer one (which projectFormatProblem refuses).
 */
export function stampNewestVersion(data, appVersion) {
  const newest = data?.newestAppVersion
  if (newest === appVersion || (typeof newest === 'string' && isNewerVersion(newest, appVersion))) return null
  return { ...data, newestAppVersion: appVersion }
}
