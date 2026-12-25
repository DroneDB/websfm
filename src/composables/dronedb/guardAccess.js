// An action on a project of the list is refused when its owner is not signed in.
import { ProjectAccessError } from '../../core/dronedb/projectState.js'
import { msg } from '../../core/i18n/msg.js'
import { useLog } from '../useLog.js'
import { showToast } from '../useToasts.js'

/** Run `work`; a refusal for the owner is told to the user, and → false. */
export async function guardAccess(work) {
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof ProjectAccessError)) throw error
    useLog().log(error.message, 'error', 'Project')
    showToast(msg('dronedb.notYours'), { kind: 'error', ms: 6000 })
    return false
  }
}
