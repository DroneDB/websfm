// The detail of the depth maps where it is left to WebSfM ('auto'): High where the limits
// and the memory and storage of the computer take it and its depth maps are estimated to be
// made in good time, else Medium. A project keeps the detail that its depth maps were made
// at, so a continued or repeated run uses the same. Pure; the facts are gathered by
// stores/reconstruction/depthDetail.js.

import { DENSE_TUNING } from '../tuning.js'
import { msg, scoped } from '../i18n/msg.js'
import { roughDuration } from '../runTimes.js'
import { DETAILS, DETAIL_SCALE } from '../dronedb/capacityGate.js'

const A = scoped('depthMaps.auto')

export const AUTO_DETAIL = 'auto'
export const HIGH_DETAIL = 'high'
/** What 'auto' takes where High is not for this computer or project. */
export const BASE_DETAIL = 'medium'
/** The detail of a bench run that names none: a measurement is never at the automatic one. */
export const BENCH_DETAIL = 'medium'

export const detailName = (detail) => msg(`depthMaps.quality.${detail}.label`)

/** The detail a project has: the one it keeps, else (a project that kept none) that of the
 *  run that made its depth maps (`made`), unless their `scale` is known and is not that
 *  detail's, as after a size set by hand; null for neither. */
export function keptDetail(kept, made, scale = null) {
  const own = scale == null || scale === DETAIL_SCALE[made] ? made : null
  return [kept, own].find((d) => DETAILS.includes(d)) ?? null
}

/**
 * @param {object} p
 * @param {string | null} [p.kept]     keptDetail's
 * @param {boolean} [p.limits]         High is within the limits of this computer
 * @param {boolean} [p.memory]         the memory budget takes High with no coarser cloud
 * @param {boolean} [p.storage]        the free storage holds what High writes
 * @param {number | null} [p.seconds]  the estimate of the depth maps at High, null without one
 * @returns {{ detail: string, reason: string, seconds: number | null }}
 */
export function pickDepthDetail({ kept = null, limits = true, memory = true, storage = true, seconds = null }) {
  if (kept) return { detail: kept, reason: 'kept', seconds: null }
  const base = (reason) => ({ detail: BASE_DETAIL, reason, seconds })
  if (!limits) return base('limits')
  if (!memory) return base('memory')
  if (!storage) return base('storage')
  if (!Number.isFinite(seconds)) return base('noEstimate')
  if (seconds > DENSE_TUNING.depthHighMaxS) return base('slow')
  return { detail: HIGH_DETAIL, reason: 'estimate', seconds }
}

// The reasons of a choice that the speed decided: only then is the other of the two details
// one that this computer can run as well, and is offered before the start.
const OTHER = { estimate: BASE_DETAIL, slow: HIGH_DETAIL, noEstimate: HIGH_DETAIL }

export const otherDetail = ({ reason }) => OTHER[reason] ?? null

/** Why `choice` is the detail it is. */
export const detailReason = ({ reason, seconds }) =>
  A(`reason.${reason}`, {
    ...(Number.isFinite(seconds) && { time: roughDuration(seconds) }),
    ...(reason === 'slow' && { limit: roughDuration(DENSE_TUNING.depthHighMaxS) }),
  })

/** The line that says the choice and why. */
export const detailLine = (choice) => A('line', { detail: detailName(choice.detail), why: detailReason(choice) })

/**
 * What to tell before the maps start where the dialog did not show the choice: { title, message, detail, other } (`other`: the detail offered in its
 * place). `notice`: what the run has to tell beside it (depthDecision.js depthNotice), whose
 * title then stands, or null.
 */
export function detailNotice(choice, notice = null) {
  const line = detailLine(choice)
  return {
    title: notice?.title ?? A('title'),
    message: notice ? A('withNotice', { line, notice: notice.message }) : line,
    detail: choice.detail,
    other: otherDetail(choice),
  }
}
