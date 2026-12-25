// The questions about folders on the disk while a launch of the Hub opens: where a large
// project is kept, and reaching the folder of a project that is here already.
import { FOLDER_OFFER_TUNING } from '../../core/tuning.js'
import { bigImportOffer, folderStorageSupported, isFolderProject } from '../../core/io/folderProject.js'
import { formatBytes } from '../../core/formatBytes.js'
import { useProjectsStore } from '../../stores/useProjectsStore.js'
import { chooseDialog, confirmDialog } from '../useConfirmations.js'
import { t, tx } from '../useI18n.js'
import { useLog } from '../useLog.js'
import { pickDirectory } from '../useProjectLifecycle.js'

/**
 * Offer a folder on the disk for a new project of `bytes`, when that is large or the
 * browser has no room for it.
 * @param {object} options
 * @param {number} options.bytes
 * @param {string} options.message what the question says
 * @param {boolean} [options.fits] false: the browser's storage is too small
 * @param {(dirHandle: *) => boolean|Promise<boolean>} [options.accept] whether the picked
 *   folder can be used; the question comes again when it cannot
 * @returns the handle of the folder, or null for the browser's storage
 */
export async function chooseFolder({ bytes, message, fits = true, accept = () => true, confirm = confirmDialog }) {
  const offer = bigImportOffer({
    entry: {},
    folderSupported: folderStorageSupported(),
    batchBytes: bytes,
    minBytes: fits ? FOLDER_OFFER_TUNING.photosGiB * 1024 ** 3 : 0,
  })
  if (!offer.offer) {
    if (fits && offer.reason === 'no-folder-access')
      useLog().log(
        `A project of ${formatBytes(bytes)} goes to the browser's storage, which it may clear`,
        'warn',
        'Project',
      )
    return null
  }
  for (;;) {
    const choose = await confirm({
      title: t('dronedb.folder.title'),
      message,
      confirmLabel: t('dronedb.folder.choose'),
      cancelLabel: t(fits ? 'dronedb.folder.browser' : 'common.cancel'),
      danger: false,
    })
    if (!choose) return null
    // The click that answered is the gesture the picker needs.
    const dirHandle = await pickDirectory()
    if (dirHandle && (await accept(dirHandle))) return dirHandle
  }
}

/**
 * Bring the files of project `id` within reach of this tab. Those of a folder are read
 * through a handle that each tab connects, which the browser may allow only after a click;
 * a folder that moved is chosen again. One that was deleted cannot be: the user can then
 * go on with the copy in the dataset.
 * @returns {Promise<'reached'|'dataset'|null>} null when the user gave up
 */
export async function reachProject(id, { choose = chooseDialog } = {}) {
  const projects = useProjectsStore()
  let error = null
  for (;;) {
    const plan = await projects.openPlan(id)
    const entry = projects.projects.find((p) => p.id === id)
    if (!isFolderProject(entry)) return 'reached'
    // The browser also allows a folder that is no longer there.
    if (plan.action === 'open' && (await projects.hasProjectFiles(id))) return 'reached'
    const connectable = plan.action === 'reconnect'
    const answer = await choose({
      title: t(connectable ? 'dialog.folderReconnect.titleReconnect' : 'dialog.folderReconnect.titleFind'),
      message: [
        t('dronedb.folder.keeps', { name: entry.name, folder: entry.folderName }),
        t(connectable ? 'dialog.folderReconnect.permission' : 'dialog.folderReconnect.gone'),
        ...(connectable ? [] : [t('dronedb.folder.deleted')]),
        ...(error ? [t('dronedb.folder.failed', { reason: tx(error) })] : []),
      ].join(' '),
      confirmLabel: t(connectable ? 'dialog.folderReconnect.connect' : 'dialog.folderReconnect.choose'),
      altLabel: t(connectable ? 'dialog.folderReconnect.choose' : 'dronedb.folder.useDataset'),
      danger: false,
    })
    if (!answer) return null
    if (!connectable && answer === 'alt') return 'dataset'
    let result
    if (connectable && answer === 'confirm') result = await projects.reconnectProjectFolder(id)
    else {
      const dirHandle = await pickDirectory()
      result = dirHandle ? await projects.relinkProjectFolder(id, dirHandle) : { ok: true }
    }
    error = result.ok ? null : result.error
  }
}
