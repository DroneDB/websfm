// What an orthophoto takes of the memory budget, and the run that fits it: how many
// workers, how large their blocks, how many photos each decodes ahead, how much of the
// photos stays in memory. Every plan here gives the same ortho, bit for bit
// (core/products/ortho.js), so they are tried by the time they take. Pure.
//
// What the plan counts, all of it that passes 50 MB on some project (W × H: the ortho, B:
// its blocks' side, w: the workers, a: the photos each decodes ahead, n: a photo's pixels,
// p: the same as decoded, m: a depth map's pixels):
//   the surface          5 B a cell, twice while it is copied to shared memory; a mesh and its
//                        copy in the frame beside it while it is made
//   the survey           (1 + a) maps of 7 B (11 with their cost) × m, a decodes, 203 B a
//                        cell of the seams' grid (at most 2²⁰), 64 B a sighting of the
//                        colour balance
//   the labels           4 B a run, guessed at W·H / 2; twice while they are handed over, or
//                        throughout without shared memory
//   which pixels are read  m / 64 B a photo, on the page and twice at each worker
//   a block's window     w · (B + the halo)² · 19 B (labels), 24 (best), 48 (average), 53
//                        (mosaic) or 98 (multiband)
//   finished blocks      w · 2 · (6 B² + 6.7 B²): as they wait, and as the writer cuts them
//   a photo's decode     w · a · (4.6 n + 8 p)
//   the depth maps       w · from (1 + a) to all of them, 4 B (8 with their cost) × m
//   the photos           3 B × p, whole tiles; in memory up to the plan's share, and for each
//                        one read from a file 1 + a in the worker's cache
//   the file's levels    4 B · W·H / 64 (blocks of 2,048) or / 16 (of 1,024), three times
//                        that at the end

import { formatBytes } from '../formatBytes.js'
import { planWithReductions } from '../memLedger.js'
import { storageShortfall } from '../storageForecast.js'
import {
  ORTHO_BLOCK_MIN,
  maxWindow,
  orthoBlockBytes,
  orthoCoreBytes,
  orthoCutBytes,
  orthoOverviewBytes,
  orthoSeamSurveyBytes,
  orthoWriterBytes,
} from './orthoBlocks.js'
import { mosaicMode, orthoGainSurveyBytes, orthoHalo } from './orthoMosaic.js'

// What the labels of a mosaic take past the plan's guess, in all their copies.
const labelsOver = ({ labelBytes, labelCopies = 1 }, actual) => labelCopies * Math.max(0, actual - labelBytes)

/** What a run on plan `memory` has for its photos: the plan's share, less what the labels
 *  (`labelBytes`, known once every block is labelled) take past the plan's guess. */
export const orthoPhotoRoom = (memory, labelBytes = 0) =>
  Math.max(0, memory.photoBytes - labelsOver(memory, labelBytes))

/** The peak of a run on plan `memory` that keeps `photos` bytes of its photos: those past
 *  what it has for them go to files. */
export const orthoPeakBytes = (memory, photos, labelBytes = 0) =>
  Math.ceil(
    memory.bytes -
      memory.photoBytes +
      labelsOver(memory, labelBytes) +
      Math.min(orthoPhotoRoom(memory, labelBytes), photos),
  )

/** What the temporary files of such a run take, about. */
export const orthoFilesBytes = (memory, photos, labelBytes = 0) =>
  Math.max(0, photos - orthoPhotoRoom(memory, labelBytes))

/** The error of a run whose photos fit neither in memory nor in files that take `bytes`. */
export const orthoStorageError = (bytes, { freeBytes = null, cause } = {}) =>
  new Error(
    `the photos that do not fit in memory need about ${formatBytes(bytes)} of browser storage for temporary files, ` +
      (freeBytes == null ? 'and it is full' : `and ${formatBytes(freeBytes)} of it is free`) +
      (cause ? ` (${cause.message ?? cause})` : '') +
      '. Free storage, for example by deleting a project, or raise the memory budget (Settings ▸ Compute)',
    { cause },
  )

/** That error before the run, where the browser's `estimate` (navigator.storage) says that
 *  files of `bytes` do not fit; else null. */
export function orthoStorageShortage(bytes, estimate) {
  if (!(bytes > 0)) return null
  const { short, freeBytes } = storageShortfall(bytes, estimate, { margin: 1 })
  return short ? orthoStorageError(bytes, { freeBytes }) : null
}

// Run-length labels (orthoCrops.js encodeRuns), bytes per ortho cell: 4 B a run, and runs of
// a dozen cells or more; the windows overlap. A guess: what they take past it comes off the
// photos (orthoPhotoRoom).
const LABEL_BYTES_PER_CELL = 0.5
// What a run gives up in time when it decodes one photo at a time instead of the usual few.
const ONE_AHEAD_SLOWER = 0.3

/**
 * All sizes in bytes. `budget`; `most`: the most workers that take blocks; `split`: they are
 * workers beside the one that plans and writes (else that one builds it all); `shared`: the
 * workers read each other's memory; `width`, `height`, `settings` (blend, seams …): the
 * ortho; `normalBlock`: its block side with memory to spare; `surface`: the height grid;
 * `setup`: what the planning worker holds beside it while it is made (a mesh);
 * `fixed`: what the run holds throughout (maps copied to the worker); `preview`: the
 * ortho's preview; `marks`: which parts of the maps are read (orthoCrops.js); `map` /
 * `maps`: the largest depth map as the blocks read it / all of them; `surveyMap`,
 * `surveyDecode`: the same as the survey reads them (0: it decodes no photo); `sightings`:
 * the lattice points of the colour balance times the maps that see each; `decode`: the
 * buffers of one photo's decode; `photo` / `photos`: the most that is kept of one photo /
 * of all; `prefetch`: photos decoded ahead; `waiting`: finished blocks a worker may have
 * waiting for the writer.
 * → { ok: true, plan: { bytes (the peak), workers, blockSize, blockBytes, photoPrefetch,
 *     cacheBytes (a worker's depth maps), photoBytes (the photos in memory), labelBytes (a
 *     guess of the labels), labelCopies, parts } } or { ok: false, needBytes }
 */
export function planOrthoMemory(o) {
  const { budget, most, split, shared, width, height, settings, normalBlock, prefetch } = o
  const mode = mosaicMode(settings)
  const area = { width, height, ...settings, stage: undefined }
  const aheads = [...new Set([prefetch, Math.max(1, prefetch >> 1), 1])]
  const labels = mode.mosaic ? LABEL_BYTES_PER_CELL * width * height : 0
  // Without shared memory the page has the labels and each worker those of its groups.
  const labelCopies = split && !shared ? 2 : 1
  // The surface is made by one worker, then copied into shared memory for all.
  const setup = o.surface * (split && shared ? 2 : 1) + o.setup + o.fixed
  const plans = []
  for (let blockSize = normalBlock; blockSize >= Math.min(normalBlock, ORTHO_BLOCK_MIN); blockSize /= 2) {
    const block = { width, height, blockSize }
    const { ew, eh } = maxWindow(width, height, blockSize, orthoHalo(area), mode.align)
    const blocks = Math.ceil(width / blockSize) * Math.ceil(height / blockSize)
    const bytesOf = (stage) => orthoBlockBytes({ ...area, blockSize, stage })
    const colour = bytesOf(split ? 'colour' : null),
      label = mode.mosaic ? bytesOf(split ? 'labels' : null) : 0
    const overview = orthoOverviewBytes(block),
      writer = orthoWriterBytes(block)
    // Finished blocks on their way into the file, and the file's coarse levels and preview
    // at the end, made while the workers' last buffers are still there.
    const written = split ? o.waiting * (orthoCoreBytes(block) + writer) : writer
    const finish = 3 * overview + 2 * o.preview
    for (let workers = Math.max(1, most); workers >= 1; workers--)
      for (const ahead of aheads) {
        const readers = split ? workers : 0 // beside the page and the worker that plans
        // The entries a worker cannot do without: the map it is on, and those ahead.
        const least = (1 + ahead) * (o.map + o.photo)
        const surfaces = o.surface * (shared || !split ? 1 : 1 + workers)
        const throughout =
          surfaces +
          o.fixed +
          o.preview +
          overview +
          (1 + 2 * readers) * (mode.mosaic ? o.marks : 0) +
          (mode.graphcut ? (2 + readers) * orthoCutBytes(width, height) : 0)
        const survey =
          (1 + ahead) * o.surveyMap +
          ahead * o.surveyDecode +
          (settings.colourBalance ? orthoGainSurveyBytes(o.sightings) : 0) +
          (mode.graphcut ? orthoSeamSurveyBytes(width, height) : 0)
        const labelling = 2 * labels + workers * (label + least)
        const colouring = labelCopies * labels + workers * (colour + ahead * o.decode + written + least) + finish
        const bytes = Math.ceil(Math.max(setup, throughout + Math.max(survey, labelling, colouring)))
        // Rounds of blocks, each as long as a window is large. Blocks differ, so a worker more
        // helps even where it does not save a whole round.
        const rounds = (Math.ceil(blocks / workers) + Math.max(1, blocks / workers)) / 2
        const slower = (ONE_AHEAD_SLOWER * (prefetch / ahead - 1)) / Math.max(1, prefetch - 1)
        const time = rounds * ew * eh * (1 + slower)
        const parts = { surfaces, blocks: workers * (colour + written), decodes: workers * ahead * o.decode }
        plans.push({
          bytes,
          workers,
          blockSize,
          blockBytes: colour,
          photoPrefetch: ahead,
          labelBytes: labels,
          labelCopies,
          least,
          time,
          parts,
        })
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
  const maps = plan.workers * (least + more)
  const { surfaces, blocks, decodes } = plan.parts
  return {
    ok: true,
    plan: {
      ...plan,
      bytes: Math.ceil(plan.bytes + plan.workers * more + photoBytes),
      cacheBytes: Math.floor(least + more),
      photoBytes: Math.floor(photoBytes),
      parts: {
        ...plan.parts,
        maps,
        photos: photoBytes,
        rest: Math.max(0, plan.bytes + plan.workers * more - surfaces - blocks - decodes - maps),
      },
    },
  }
}
