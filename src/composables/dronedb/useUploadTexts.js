// The words for a refused or failed upload (utils/dronedb/uploads.js), for every dialog
// that sends files to a dataset.
import { t } from '../useI18n.js'

const REASONS = new Set([
  'changed',
  'exists',
  'inProgress',
  'refused',
  'tooLarge',
  'quota',
  'unauthorized',
  'forbidden',
  'notFound',
  'unavailable',
  'network',
  'busy',
  'cancelled',
  'incomplete',
  'sizeMismatch',
  'sourceChanged',
  'sourceUnreadable',
  'http',
])

/** @param {{ reason: string, message?: string, outcomeUnknown?: boolean }} result of an upload's run() */
export function uploadReasonText(result) {
  const reason = REASONS.has(result.reason) ? result.reason : 'refused'
  const text = t(`dronedbPublish.reason.${reason}`, { message: result.message ?? '' })
  return result.outcomeUnknown ? `${text} ${t('dronedbPublish.reason.outcomeUnknown')}` : text
}
