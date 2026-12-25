// Opening a project file of a dataset, from a launch record that names one.
import { t } from '../useI18n.js'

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
// eslint-disable-next-line no-unused-vars
export async function openDatasetProject(record, context) {
  return { ok: false, reason: t('dronedb.screen.projectUnavailable') }
}
