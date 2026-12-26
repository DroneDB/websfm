// What an orthophoto takes of the memory budget, and the run that fits it: how many
// workers, how large their blocks, how many photos each decodes ahead, how much of the
// photos stays in memory. Every plan here gives the same ortho, bit for bit
// (core/products/ortho.js), so they are tried by the time they take. Pure.

import { planWithReductions } from '../memLedger.js'
import {
  ORTHO_BLOCK_MIN,
  maxWindow,
  orthoBlockBytes,
  orthoCoreBytes,
  orthoCutBytes,
  orthoSeamSurveyBytes,
} from './orthoBlocks.js'
import { mosaicMode, orthoHalo } from './orthoMosaic.js'

/** The peak of a run on plan `memory` that keeps `photos` bytes of its photos: those past
 *  the plan's share of the memory go to files. */
export const orthoPeakBytes = (memory, photos) =>
  Math.ceil(memory.bytes - memory.photoBytes + Math.min(memory.photoBytes, photos))

// Run-length labels (orthoCrops.js encodeRuns), bytes per ortho cell: 4 B a run, and runs of
// a dozen cells or more; the windows overlap.
const LABEL_BYTES_PER_CELL = 0.5
// What a run gives up in time when it decodes one photo at a time instead of the usual few.
const ONE_AHEAD_SLOWER = 0.3

/**
 * All sizes in bytes. `budget`; `most`: the most workers that take blocks; `split`: they are
 * workers beside the one that plans and writes (else that one builds it all); `width`,
 * `height`, `settings` (blend, seams …): the ortho; `normalBlock`: its block side with
 * memory to spare; `surface`: the height grid, `sharedSurface`: once for all the workers;
 * `fixed`: what the run holds throughout (overviews, maps copied to the worker); `map` /
 * `maps`: the largest depth map as the blocks read it / all of them; `surveyMap`,
 * `surveyDecode`: the same as the survey reads them (0: it decodes no photo); `decode`: the
 * buffers of one photo's decode; `photo` / `photos`: the most that is kept of one photo /
 * of all; `prefetch`: photos decoded ahead; `waiting`: finished blocks a worker may have
 * waiting for the writer.
 * → { ok: true, plan: { bytes (the peak), workers, blockSize, blockBytes, photoPrefetch,
 *     cacheBytes (a worker's depth maps), photoBytes (the photos in memory), parts } }
 *   or { ok: false, needBytes }
 */
export function planOrthoMemory(o) {
  const { budget, most, split, width, height, settings, normalBlock, prefetch } = o
  const mode = mosaicMode(settings)
  const area = { width, height, ...settings, stage: undefined }
  const aheads = [...new Set([prefetch, Math.max(1, prefetch >> 1), 1])]
  const plans = []
  for (let blockSize = normalBlock; blockSize >= Math.min(normalBlock, ORTHO_BLOCK_MIN); blockSize /= 2) {
    const { ew, eh } = maxWindow(width, height, blockSize, orthoHalo(area), mode.align)
    const blocks = Math.ceil(width / blockSize) * Math.ceil(height / blockSize)
    const bytesOf = (stage) => orthoBlockBytes({ ...area, blockSize, stage })
    const colour = bytesOf(split ? 'colour' : null),
      label = mode.mosaic && split ? bytesOf('labels') : 0
    for (let workers = Math.max(1, most); workers >= 1; workers--)
      for (const ahead of aheads) {
        // The entries a worker cannot do without: the map it is on, and those ahead.
        const least = (1 + ahead) * (o.map + o.photo)
        const each =
          Math.max(
            colour + ahead * o.decode + (split ? o.waiting * orthoCoreBytes({ width, height, blockSize }) : 0),
            label,
          ) + least
        const surfaces = o.surface * (o.sharedSurface || !split ? 1 : 1 + workers)
        const labels = mode.mosaic ? LABEL_BYTES_PER_CELL * width * height : 0
        const throughout = surfaces + o.fixed + (mode.graphcut ? orthoCutBytes(width, height) : 0)
        const survey =
          (1 + ahead) * o.surveyMap + ahead * o.surveyDecode + (mode.graphcut ? orthoSeamSurveyBytes(width, height) : 0)
        const bytes = Math.ceil(throughout + Math.max(survey, labels + workers * each))
        // Rounds of blocks, each as long as a window is large. Blocks differ, so a worker more
        // helps even where it does not save a whole round.
        const rounds = (Math.ceil(blocks / workers) + Math.max(1, blocks / workers)) / 2
        const slower = (ONE_AHEAD_SLOWER * (prefetch / ahead - 1)) / Math.max(1, prefetch - 1)
        const time = rounds * ew * eh * (1 + slower)
        const parts = {
          surfaces,
          fixed: o.fixed,
          labels,
          blocks: workers * colour,
          decodes: workers * ahead * o.decode,
        }
        plans.push({ bytes, workers, blockSize, blockBytes: colour, photoPrefetch: ahead, least, time, parts })
      }
  }
  // (as many workers as blocks at most: more only hold memory)
  plans.sort((a, b) => a.time - b.time || a.bytes - b.bytes)
  const fit = planWithReductions(budget, { same: plans })
  if (!fit.ok) return fit
  // What is left: two parts in five for more depth maps at each worker, the rest for the
  // photos, neither more than there is to keep.
  const { least, time: _time, ...plan } = fit.plan
  const spare = budget - plan.bytes
  const more = Math.min(Math.max(0, o.maps - least), (0.4 * spare) / plan.workers)
  const photoBytes = Math.min(o.photos, spare - plan.workers * more)
  return {
    ok: true,
    plan: {
      ...plan,
      bytes: Math.ceil(plan.bytes + plan.workers * more + photoBytes),
      cacheBytes: Math.floor(least + more),
      photoBytes: Math.floor(photoBytes),
      parts: { ...plan.parts, maps: plan.workers * (least + more), photos: photoBytes },
    },
  }
}
