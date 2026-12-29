// A whole matching run: pair selection (exhaustive, sequential, by position or
// footprint), the subset gate, the worker pool and the WebGPU router, progress and
// one save at the end. Split out of useMatchesStore; `deps` are the store's state
// and helpers, and `beginBatch` / `endBatch` / `bumpGeneration` its counters.
import { msg } from '../../core/i18n/msg.js'
import { toRaw } from 'vue'
import {
  completeOutcome,
  countOutcome,
  matchRunClosing,
  noOutcomes,
  outcomeCounts,
} from '../../core/features/matchSummary.js'
import { canContinue, holdingWrites, journalKey, journalSettings, startJournal } from '../../core/runJournal.js'
import {
  matchDescriptors,
  POOL_SIZE,
  matchDescriptorsGpu,
  matchGpuBegin,
  matchGpuEnd,
  GPU_MATCH_WORKER,
  turnProbeFeatures,
  turnProbeMatch,
  warmMatcher,
} from '../../workers/computeClient.js'
import { createGpuMatchRun } from './gpuMatchRun.js'
import { createMatchProcessors, keepSide, sidesOf } from './matchProcessors.js'
import { createDescriptorCache } from '../../core/features/descriptorCache.js'
import { matchingConcurrency } from '../../core/features/detectConcurrency.js'
import { formatBytes } from '../../core/formatBytes.js'
import { SUBSET_GATE_SIZE_DEFAULTS, subsetGateSceneScale } from '../../core/features/subsetGate.js'
import {
  preselectPairs,
  positionsForProximity,
  preselectByFootprintOverlap,
  footprintOverlap,
} from '../../core/features/preselect.js'
import { planBridgeRepair, bridgeKey, graphPieces, retryIsWorse } from '../../core/features/bridgeRepair.js'
import { gapDetectSettings, planGapRedetect } from '../../core/features/gapRedetect.js'
import { decideTurns, planTurnProbes, turnSearchPieces } from '../../core/features/turnSearch.js'
import { photoSourceOf } from '../../utils/image.js'
import { laterPassSpan, pairPassEnd, spanFraction } from '../../core/features/matchProgress.js'
import { matchSteps } from '../../core/runSteps.js'
import { sequentialPairs } from '../../core/features/sequentialPairs.js'
import { descriptorLoader, selectRetrievalPairs } from './retrievalRun.js'
import { spreadExtras } from '../../core/features/retrieval.js'
import { findRigs, rigMembership, rigPairs, rigSummary } from '../../core/sensors/rig.js'
import { isImageEnabled } from '../../core/imageEnabled.js'
import { detectorLabel, learnedDetector, lightGlueModelFor } from '../../core/features/learnedDetectors.js'
import { flexGlueModelIds } from '../../core/features/flexglue.js'
import { resolveBackend } from '../../core/features/ort.js'
import { hasWebGpu } from '../../utils/browserCaps.js'
import { MATCH_DEFAULTS } from '../../core/defaults.user.js'
import { COMPUTE_TUNING, MATCH_TUNING, RETRIEVAL_TUNING } from '../../core/tuning.js'
import { applyTuningOverrides } from '../tuningOverrides.js'
import { createGpuRunLimits, sayNoGpuPlan } from '../gpuStep.js'
import { FORCED } from '../stepDecision.js'
import { CPU, GPU, REASONS, decide, decideAfterCheck } from '../../core/computeDecision.js'
import { rateEntry, rateOfChecks } from '../../core/rateProbe.js'
import { planMatchVram } from '../../core/vramPlan.js'
import { buildScaleContext, describeScaleContext, resolveScaledPx } from '../../core/scaleContext.js'
import { useFootprintsStore } from '../useFootprintsStore.js'
import { useImagesStore } from '../useImagesStore.js'
import { useModelsStore } from '../useModelsStore.js'
import { nounFor, pluralize } from '../../core/textFormat.js'
import { withMemoryStep, budgetWithin, reserveFor } from '../memory.js'
import { journalIn } from '../runJournals.js'

// A count in a log line, in English as the line is (docs/conventions.md ▸ The console).
const en = (n) => n.toLocaleString('en')

export const descCacheMiBFor = (wantedMiB, allowanceBytes) =>
  Math.min(wantedMiB, Math.max(256, Math.floor(allowanceBytes / 2 / 2 ** 20)))

export function createMatchAll({
  log,
  matchPair,
  matchRun,
  matchStore,
  pairId,
  posesStore,
  projects,
  save,
  touch,
  nextSaved,
  beginBatch,
  endBatch,
  bumpGeneration,
  holdMatches,
  readPairMatches,
  placePairs,
  dropPlaces,
}) {
  // Camera positions (project CRS) from imported poses, keyed by image **uuid** —
  // the key every preselect step downstream uses (pairId is uuid-based). Poses link
  // to images by image.id (the name/size composite), so bridge id→uuid via the image
  // list; only resolved poses (imageId set, x/y present) count.
  function positionsByUuid(images) {
    const poseById = new Map()
    for (const p of posesStore.poses) {
      if (p.enabled !== false && p.imageId && Number.isFinite(p.x) && Number.isFinite(p.y)) poseById.set(p.imageId, p)
    }
    const linked = []
    for (const img of images) {
      const pose = poseById.get(img.id)
      if (pose) linked.push({ uuid: img.uuid, pos: [pose.x, pose.y] })
    }
    return new Map(positionsForProximity(linked, projects.currentCrs).map((item) => [item.uuid, item.pos]))
  }

  // Best footprint outer-ring per image, keyed by image **uuid** (same id→uuid
  // bridge as positionsByUuid). Prefers a computed set (one polygon per image, in
  // the project frame) over an imported one; first match wins otherwise.
  function footprintRingsByUuid(images) {
    const ringById = new Map() // image.id -> { ring, source }
    for (const set of useFootprintsStore().sets) {
      for (const fp of set.footprints) {
        if (!fp.imageId || !fp.rings?.length) continue
        const existing = ringById.get(fp.imageId)
        if (!existing || (existing.source !== 'computed' && set.source === 'computed'))
          ringById.set(fp.imageId, { ring: fp.rings[0], source: set.source })
      }
    }
    const m = new Map()
    for (const img of images) {
      const e = ringById.get(img.id)
      if (e) m.set(img.uuid, e.ring)
    }
    return m
  }

  // A pair's overlap evidence for bridge repair when it was never matched: footprint
  // overlap (0–1), else camera proximity relative to the block's typical spacing.
  function unmatchedPairScore(ready) {
    const rings = footprintRingsByUuid(ready)
    if (rings.size >= 2)
      return (a, b) => (rings.has(a) && rings.has(b) ? footprintOverlap(rings.get(a), rings.get(b)) : 0)
    const pos = positionsByUuid(ready)
    if (pos.size < 2) return null
    const pts = [...pos.values()]
    const nearest = pts
      .map((p) => Math.min(...pts.filter((q) => q !== p).map((q) => Math.hypot(p[0] - q[0], p[1] - q[1]))))
      .sort((x, y) => x - y)
    const spacing = nearest[nearest.length >> 1] || 1
    return (a, b) => {
      const p = pos.get(a),
        q = pos.get(b)
      return p && q ? Math.exp(-Math.hypot(p[0] - q[0], p[1] - q[1]) / (3 * spacing)) : 0
    }
  }

  // Match again the pairs planBridgeRepair proposes, then log whether the pieces
  // joined. Pairs this run had not matched join `pairs`, so its totals include them.
  // `planned`: the plan of this round that a stopped run had made; else `onPlan` gets the
  // new one, for the journal. A round done twice leaves what it left once.
  // `grew`: fewer images outside the main block or hanging on it by a thread.
  async function repairSplits(
    ready,
    pairs,
    settings,
    { round, tried, tally, untally, disown, gpuRun, concurrency, canMatch, isCancelled, onPair, planned, onPlan },
  ) {
    const byUuid = new Map(ready.map((im) => [im.uuid, im]))
    const ids = [...byUuid.keys()]
    // The links of the store, as the solve will use them, here and in the passes that detect
    // photos again: also those of a pair that failed in this run and keeps its earlier matches,
    // which are valid.
    const entriesOf = () =>
      [...matchStore.value.values()]
        .filter((e) => byUuid.has(e.idA) && byUuid.has(e.idB))
        .map((e) => ({ ...e, disabled: e.enabled === false }))
    const planOpts = {
      minComponent: settings.bridgeMinComponent,
      maxPairs: settings.bridgeMaxPairs,
      perComponent: settings.bridgePerComponent,
      retryMinRaw: settings.bridgeRetryMinRaw,
      weakInliers: settings.bridgeWeakInliers,
      weakCut: settings.bridgeWeakCut,
    }
    const plan =
      planned ??
      planBridgeRepair({
        imageIds: ids,
        entries: entriesOf(),
        scoreUnmatched: unmatchedPairScore(ready),
        tried,
        opts: planOpts,
      })
    if (plan.components < 2 && !plan.weakPieces) return {}
    const split =
      plan.components > 1 ? `in ${plan.components} pieces (largest ${plan.mainSize}/${ids.length} images` : ''
    const thread = plan.weakPieces
      ? `${pluralize(plan.weakImages, 'image')} in ${pluralize(plan.weakPieces, 'piece')} ` +
        `${plan.weakPieces === 1 ? 'hangs' : 'hang'} on the main block by pairs of fewer than ` +
        `${settings.bridgeWeakInliers} inliers (${settings.bridgeWeakCut} in all)`
      : ''
    if (!plan.pairs.length) {
      log(
        (split ? `The match graph is ${split}` : '') +
          (split && thread ? '; ' : '') +
          thread +
          (plan.pieces || plan.weakPieces
            ? '; no pair between them is worth matching again'
            : '; only single images are cut off'),
        'info',
        'Matching',
      )
      return {}
    }
    const nNew = plan.pairs.filter((p) => p.source === 'new').length
    for (const p of plan.pairs) tried.add(bridgeKey(p.idA, p.idB))
    log(
      (split ? `The match graph is ${split}, ${plan.detached} outside` : '') +
        (split && thread ? '; ' : '') +
        thread +
        `. Bridge repair${round > 1 ? ` round ${round}` : ''}: matching ` +
        `${pluralize(plan.pairs.length, 'pair')} between the main block ` +
        `and ${pluralize(plan.pieces + plan.weakPieces, 'piece')} again (${plan.pairs.length - nNew} retried, ${nNew} not tried before), ` +
        `without the subset gate, ratio ${settings.bridgeRatioThreshold}, min inlier ratio ${settings.bridgeMinInlierRatio}, ` +
        `${settings.bridgeVerifier === 'magsac' ? 'MAGSAC++' : 'RANSAC'}`,
      'info',
      'Matching',
    )
    const repairSettings = {
      ...settings,
      _skipSubsetGate: true,
      ratioThreshold: Math.max(settings.ratioThreshold, settings.bridgeRatioThreshold),
      minInlierRatio: Math.min(settings.minInlierRatio, settings.bridgeMinInlierRatio),
      verifier: settings.bridgeVerifier ?? settings.verifier,
      lgMaxKeypoints: Math.round(settings.lgMaxKeypoints * (settings.bridgeLgKeypointScale ?? 1)),
    }
    const work = plan.pairs.map(({ idA, idB }) => [byUuid.get(idA), byUuid.get(idB)])
    if (!(await canMatch(work))) return { cancelled: isCancelled() }
    if (!planned) await onPlan(plan)
    // A pair matched again keeps its first outcome when the retry does worse: a weak
    // bridge (the graph's link to its piece) retried at these gates can be rejected. (One
    // that fails or is cancelled mid-pair keeps it by itself, matchPairOnce.)
    const before = new Map() // `own`: the first outcome is of this run, not kept from an earlier one
    const inRun = new Set(pairs.map(([a, b]) => pairId(a.uuid, b.uuid)))
    for (const [a, b] of work) {
      const pid = pairId(a.uuid, b.uuid)
      const known = matchStore.value.get(pid)
      if (!inRun.has(pid)) pairs.push([a, b])
      if (!known) continue
      const own = untally(pid, known)
      if (known.status === 'done' && known.inlierCount > 0) {
        const m = await readPairMatches(pid)
        if (m?.length) before.set(pid, { entry: known, matches: m.slice(), own })
      }
    }
    const keepBetter = (pid) => {
      const old = before.get(pid)
      const now = matchStore.value.get(pid)
      // (Removed meanwhile, it does not come back.)
      if (!old || !now || !retryIsWorse(now, old.entry)) return
      if (now.status === 'done') untally(pid, now)
      matchStore.value.set(pid, old.entry)
      holdMatches(pid, old.entry, old.matches)
      if (old.own) tally(pid, old.entry)
      else disown(pid)
      touch()
    }
    const cache = createDescriptorCache({ pairs: work, budgetBytes: settings.descCacheMiB * 2 ** 20 })
    gpuRun?.setPairOrder(work)
    let cursor = 0
    let joined = 0,
      finished = 0
    onPair(0, work.length)
    const drain = async () => {
      while (cursor < work.length) {
        if (isCancelled()) return
        const [a, b] = work[cursor++]
        try {
          // The kept outcome is back in the store in the same step: a save between the two
          // would write the worse retry.
          const done = (pid, entry) => {
            tally(pid, entry)
            keepBetter(pid)
          }
          await matchPair(a, b, repairSettings, done, cache, gpuRun)
        } finally {
          keepBetter(pairId(a.uuid, b.uuid))
        }
        cache.release(a.uuid)
        cache.release(b.uuid)
        const e = matchStore.value.get(pairId(a.uuid, b.uuid))
        if (e?.status === 'done' && e.inlierCount > 0 && !e.weak) joined++
        onPair(++finished, work.length)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, work.length) }, drain))
    if (isCancelled()) return { cancelled: true }
    const after = planBridgeRepair({ imageIds: ids, entries: entriesOf(), opts: { ...planOpts, maxPairs: 0 } })
    const loose = (p) => p.detached + p.weakImages
    log(
      `Bridge repair accepted ${joined}/${pluralize(work.length, 'pair')}; the graph is now in ` +
        `${pluralize(after.components, 'piece')}, the largest ${after.mainSize}/${ids.length} images ` +
        `(was ${plan.mainSize})` +
        (plan.weakPieces || after.weakPieces
          ? `; ${pluralize(after.weakImages, 'image')} still ${after.weakImages === 1 ? 'hangs' : 'hang'} by a thread (was ${plan.weakImages})`
          : ''),
      loose(after) < loose(plan) ? 'info' : 'info',
      'Matching',
    )
    return { joined, grew: loose(after) < loose(plan) && loose(after) > 0 }
  }

  // Detect the photos of `again.groups` again ({ detect: settings, ids }), one group after
  // another, and match all their pairs again: runs of their own, whose journals are a part of
  // this run's (`book`). Detecting a photo deletes its pairs, so the journal says from before
  // the first deletion until the last pair is matched what is still to be done.
  // → { pairs, failed }: matched, and not; { cancelled }; or { nothing: true } when none could
  // be matched, which leaves the journal where it is, to match them when the run is continued.
  async function detectAndMatchAgain(images, settings, requested, again, { book, onDetect, onMatch, shouldCancel }) {
    const part = {
      save: (journal) => {
        again.part = journal
        return book.save(again)
      },
      end: async () => {},
    }
    const ids = again.groups.flatMap((g) => g.ids)
    while (again.at < again.groups.length) {
      const group = again.groups[again.at]
      const before = again.groups.slice(0, again.at).reduce((n, g) => n + g.ids.length, 0)
      const run = await useImagesStore().detectAll(
        // `_matchAgain`: no "re-match these" per image.
        { ...group.detect, onlyIds: group.ids, _matchAgain: true, ...budgetWithin(settings) },
        null,
        (k, _n, name) => onDetect(before + k, ids.length, name, group),
        shouldCancel,
        { resume: again.part, journalAt: part },
      )
      if (shouldCancel?.()) return { cancelled: true }
      if (run?.saved === false) book.lose(run.lastSaved)
      again.at++
      again.part = null
      await book.save(again)
    }
    const record = matchRun.value
    const outcome = await matchAll(
      images,
      {
        ...requested,
        // `requested` is without the GPU switch: these pairs go where the run's own may go.
        useGpu: settings.useGpu,
        ...budgetWithin(settings),
        onlyIds: ids,
        gapRedetect: false,
        turnSearch: false,
        onlyNewPairs: false,
      },
      onMatch,
      shouldCancel,
      { resume: again.part, journalAt: part, lostGpu: book.lostGpu },
    )
    matchRun.value = record
    if (shouldCancel?.()) return { cancelled: true }
    const { matched = 0, failed = 0 } = outcome ?? {}
    if (outcome?.matched === undefined || (failed && !matched)) return { nothing: true }
    book.recount()
    return { pairs: matched, failed }
  }

  // Detect again at full size the photos of the pieces bridge repair left apart, with
  // their partners in the main block (core/features/gapRedetect.js), and match their
  // pairs again: a run of matchAll on them. → the summary kept on the run record, or
  // null when nothing was apart. `span`: the part of the bar this step fills.
  async function redetectGaps(images, ready, settings, requested, { onProgress, shouldCancel, span, book }) {
    const byUuid = new Map(ready.map((im) => [im.uuid, im]))
    const ids = [...byUuid.keys()]
    const entriesOf = () =>
      [...matchStore.value.values()]
        .filter((e) => byUuid.has(e.idA) && byUuid.has(e.idB))
        .map((e) => ({ ...e, disabled: e.enabled === false }))
    const pieceOpts = {
      minComponent: settings.bridgeMinComponent,
      weakInliers: settings.bridgeWeakInliers,
      weakCut: settings.bridgeWeakCut,
    }
    const apartNow = () => graphPieces({ imageIds: ids, entries: entriesOf(), opts: pieceOpts })
    const stopped = book.stopped('gap')
    const plan =
      stopped?.plan ??
      planGapRedetect({
        pieces: apartNow().pieces,
        entries: entriesOf(),
        images: new Map(ready.map((im) => [im.uuid, { detector: im.detector, detectScale: im.detectScale }])),
        imageCount: ready.length,
        opts: {
          maxScale: settings.gapMaxScale,
          partnerShare: settings.gapPartnerShare,
          maxShare: settings.gapMaxShare,
        },
      })
    if (plan.skipped === 'none') return null
    const apart = `${pluralize(plan.apart, 'image')} ${plan.apart === 1 ? 'is' : 'are'} still apart after bridge repair`
    if (plan.skipped) {
      log(
        `${apart}; ` +
          {
            native: 'they were detected at full size already, so detecting them again adds nothing',
            learned: 'their features are from a learned detector, which is not detected again at full size',
            many: `they are more than ${Math.round(100 * settings.gapMaxShare)} % of the block: detect every image at full size instead`,
          }[plan.skipped],
        'info',
        'Matching',
      )
      return { skipped: plan.skipped, apart: plan.apart }
    }
    const chosen = [...plan.loose, ...plan.partners].map((u) => byUuid.get(u))
    const again =
      stopped ??
      book.begin('gap', chosen, {
        plan,
        groups: [
          {
            detect: gapDetectSettings(chosen, { maxKeypoints: settings.gapMaxKeypoints }),
            ids: chosen.map((im) => im.id),
          },
        ],
      })
    const { detect } = again.groups[0]
    log(
      `${apart}, detected at ${plan.scale.toFixed(2)}× of their size — detecting ` +
        `${pluralize(plan.loose.length, 'image')} again at full size (≤${detect.maxDim} px, tiled, ` +
        `≤${detect.maxKeypoints.toLocaleString('en-US')} keypoints) with ` +
        `${pluralize(plan.partners.length, 'image')} of the main block they share most pairs with, ` +
        `then matching their pairs again`,
      'info',
      'Matching',
    )
    const t0 = performance.now()
    // Detection is the long part (Starbuck: 18 of 24 minutes); the matching gets the rest.
    const mid = span[0] + 0.7 * (span[1] - span[0])
    const {
      pairs: pairsAgain,
      failed,
      cancelled,
      nothing,
    } = await detectAndMatchAgain(images, settings, requested, again, {
      book,
      onDetect: (k, n, name) =>
        onProgress?.(k, n, msg('progress.label.gapDetect', { name }), spanFraction([span[0], mid], k, n), 'gap-detect'),
      onMatch: (k, n, label, f) => onProgress?.(k, n, label, mid + (span[1] - mid) * (f ?? 0), 'gap-match'),
      shouldCancel,
    })
    if (cancelled || nothing) return { cancelled, nothing }
    const after = apartNow()
    const left = after.pieces.reduce((n, p) => n + p.ids.length, 0)
    const seconds = (performance.now() - t0) / 1000
    log(
      `After detecting ${pluralize(chosen.length, 'image')} again at full size and matching ` +
        `${pluralize(pairsAgain, 'pair')} again${failed ? ` (${en(failed)} failed)` : ''}, ${pluralize(left, 'image')} ${left === 1 ? 'is' : 'are'} still apart ` +
        `(was ${plan.apart}); ${(seconds / 60).toFixed(1)} min`,
      left < plan.apart ? 'info' : 'info',
      'Matching',
    )
    return {
      apart: plan.apart,
      redetected: plan.loose.length,
      partners: plan.partners.length,
      scale: plan.scale,
      maxDim: detect.maxDim,
      maxKeypoints: detect.maxKeypoints,
      pairs: pairsAgain,
      failed,
      left,
      seconds,
    }
  }

  // Find the photos of the pieces still apart that are turned against the main block
  // (core/features/turnSearch.js): a small SIFT look at each photo of the pieces and of
  // the main block, matched piece against main, says how each pair is turned; a piece
  // photo turned a quarter turn or more is detected again turned, with the settings it
  // was detected with, and its pairs are matched again. Rounds repeat while photos
  // join. → the summary kept on the run record, or null when nothing was apart.
  async function turnPieces(images, ready, settings, requested, { onProgress, shouldCancel, span, book }) {
    const byUuid = new Map(ready.map((im) => [im.uuid, im]))
    const ids = [...byUuid.keys()]
    const entriesOf = () =>
      [...matchStore.value.values()]
        .filter((e) => byUuid.has(e.idA) && byUuid.has(e.idB))
        .map((e) => ({ ...e, disabled: e.enabled === false }))
    // Pieces apart from the main block, and parts held to it only by weak pairs, however
    // many (core/features/turnSearch.js turnSearchPieces): chance pairs can tie a turned
    // flight on without placing anything.
    const piecesNow = () =>
      turnSearchPieces({
        imageIds: ids,
        entries: entriesOf(),
        minComponent: settings.bridgeMinComponent,
        weakInliers: settings.bridgeWeakInliers,
      })
    const t0 = performance.now()
    const stopped = book.stopped('turn')
    const rounds = [...(stopped?.rounds ?? [])]
    const looks = new Map() // uuid → its SIFT look, kept across rounds
    const turnOf = (u) => byUuid.get(u)?.detectSettings?.turn || 0
    // A round's photos to detect again, by the probes: → { again } (book.begin), { end } when
    // there is no further round, or { cancelled }.
    const planRound = async (round) => {
      const pieces = piecesNow()
      if (!pieces.length) return { end: true }
      const apart = new Set(pieces.flat())
      const main = ids.filter((u) => !apart.has(u))
      if (!main.length) return { end: true }
      const probes = planTurnProbes({
        pieces,
        main,
        scoreUnmatched: unmatchedPairScore(ready),
        maxPerImage: settings.turnProbesPerImage,
      })
      const need = [...new Set(probes.flatMap((p) => [p.idMain, p.idPiece]))].filter((u) => !looks.has(u))
      log(
        `${pluralize(apart.size, 'image')} in ${pluralize(pieces.length, 'piece')} still apart or hanging by a thread` +
          `${round > 1 ? ` (turn search round ${round})` : ''} — looking for photos turned against the main block: ` +
          `SIFT at ${settings.turnProbeMaxDim} px on ${pluralize(need.length, 'image')}, ${pluralize(probes.length, 'probe pair')}, ` +
          `${Math.min(POOL_SIZE, Math.max(1, need.length))} workers`,
        'info',
        'Matching',
      )
      const imagesStore = useImagesStore()
      const total = need.length + probes.length
      let k = 0
      const tick = (label) =>
        onProgress?.(++k, total, label, span[0] + 0.2 * (span[1] - span[0]) * (k / Math.max(1, total)), 'turn-probe')
      let cursor = 0
      await Promise.all(
        Array.from({ length: Math.min(POOL_SIZE, need.length) }, async () => {
          while (cursor < need.length) {
            if (shouldCancel?.()) return
            const im = byUuid.get(need[cursor++])
            await imagesStore.whenComputeReady(im)
            looks.set(
              im.uuid,
              await turnProbeFeatures(photoSourceOf(im), {
                maxDim: settings.turnProbeMaxDim,
                maxKeypoints: settings.turnProbeKeypoints,
                mask: im.mask?.blob ?? null,
              }),
            )
            tick(msg('progress.label.turnProbeImage', { name: im.name }))
          }
        }),
      )
      if (shouldCancel?.()) return { cancelled: true }
      cursor = 0
      const results = []
      await Promise.all(
        Array.from({ length: Math.min(POOL_SIZE, probes.length) }, async () => {
          while (cursor < probes.length) {
            if (shouldCancel?.()) return
            const at = cursor++
            const p = probes[at]
            const a = byUuid.get(p.idMain)
            const native = Math.max(a.meta?.width || 0, a.meta?.height || 0, 1000)
            const r = await turnProbeMatch(looks.get(p.idMain), looks.get(p.idPiece), {
              threshPx: settings.turnProbeThreshFrac * native,
            })
            // In the probes' order, not the one they end in: the first of two equal turns wins.
            results[at] = { ...p, ...r }
            tick(msg('progress.label.turnProbePairs'))
          }
        }),
      )
      if (shouldCancel?.()) return { cancelled: true }
      const decided = decideTurns({
        probes: results,
        pieces,
        turnOf,
        minInliers: settings.turnMinInliers,
        minShare: settings.turnMinShare,
      })
      const convincing = results.filter((r) => r.inliers >= settings.turnMinInliers).length
      for (const [i, p] of decided.pieces.entries()) {
        log(
          `Piece ${i + 1} (${pluralize(p.size, 'image')}): ` +
            (p.turn == null
              ? `no turn found (${pluralize(p.voters, 'photo')} with a convincing probe)`
              : `turned ${p.turn}° against the main block, by the probes of ${pluralize(p.voters, 'photo')}; ` +
                `${pluralize(p.turned, 'photo')} to detect again turned`),
          'info',
          'Matching',
        )
      }
      if (!decided.turns.size) {
        log(
          `No photo of the pieces is turned against the main block ` +
            `(${convincing}/${pluralize(results.length, 'probe')} convincing): they stay as matched`,
          'info',
          'Matching',
        )
        rounds.push({ apart: apart.size, probes: results.length, convincing, turned: 0 })
        return { end: true }
      }
      // Detect again with the settings each photo was detected with, turned: one
      // detectAll per (settings, turn) group.
      const groups = new Map()
      for (const [u, turn] of decided.turns) {
        const im = byUuid.get(u)
        const d = im.detectSettings ?? {}
        const detect = {
          detector: im.detector ?? 'sift',
          ...(d.maxDim != null ? { maxDim: d.maxDim } : {}),
          ...(d.maxDimMode != null ? { maxDimMode: d.maxDimMode } : {}),
          ...(d.maxKeypoints != null ? { maxKeypoints: d.maxKeypoints } : {}),
          ...(d.contrastThreshold != null ? { contrastThreshold: d.contrastThreshold } : {}),
          ...(d.tiling != null ? { tiling: d.tiling } : {}),
          turn,
        }
        const key = JSON.stringify(detect)
        ;(groups.get(key) ?? groups.set(key, { detect, ids: [] }).get(key)).ids.push(im.id)
      }
      const turned = [...decided.turns.keys()].map((u) => byUuid.get(u))
      return {
        again: book.begin('turn', turned, {
          round,
          rounds: [...rounds],
          numbers: { apart: apart.size, probes: results.length, convincing },
          groups: [...groups.values()],
        }),
      }
    }
    const mid = span[0] + 0.7 * (span[1] - span[0])
    for (let round = stopped?.round ?? 1; round <= settings.turnRounds; round++) {
      const planned = round === stopped?.round ? { again: stopped } : await planRound(round)
      if (planned.cancelled) return { cancelled: true }
      if (planned.end) break
      const { again } = planned
      const { apart } = again.numbers
      const {
        pairs: pairsAgain,
        failed,
        cancelled,
        nothing,
      } = await detectAndMatchAgain(images, settings, requested, again, {
        book,
        onDetect: (k, n, name, group) =>
          onProgress?.(
            k,
            n,
            msg('progress.label.turnDetect', { name, turn: group.detect.turn }),
            spanFraction([span[0] + 0.2 * (span[1] - span[0]), mid], k, n),
            'turn-detect',
          ),
        onMatch: (k, n, label, f) => onProgress?.(k, n, label, mid + (span[1] - mid) * (f ?? 0), 'turn-match'),
        shouldCancel,
      })
      if (cancelled || nothing) return { cancelled, nothing }
      const turned = again.groups.reduce((n, g) => n + g.ids.length, 0)
      const left = piecesNow().reduce((n, p) => n + p.length, 0)
      log(
        `After detecting ${pluralize(turned, 'image')} again turned and matching ` +
          `${pluralize(pairsAgain, 'pair')} again${failed ? ` (${en(failed)} failed)` : ''}, ${pluralize(left, 'image')} ${left === 1 ? 'is' : 'are'} still apart ` +
          `(was ${apart})`,
        left < apart ? 'info' : 'info',
        'Matching',
      )
      rounds.push({ ...again.numbers, turned, pairs: pairsAgain, failed, left })
      if (left >= apart) break
    }
    if (!rounds.length) return null
    return { rounds, seconds: (performance.now() - t0) / 1000 }
  }

  // `resume`: the journal a dead tab's run left (core/runJournal.js, the Continue prompt on
  // open). The pairs it lists are kept as saved; only the rest are matched.
  // → { matched, failed } pairs, of a run that went through them all; `unfinished`: it left its
  // journal, to be continued (repairPhotos).
  async function matchAll(images, settings = {}, onProgress, shouldCancel, options = {}) {
    // The GPU here is brute force and the learned matchers alike.
    return withMemoryStep('match', settings, { gpu: !!settings.useGpu, source: 'Matching' }, (step) =>
      runMatch(step, images, onProgress, shouldCancel, options),
    )
  }

  async function runMatch(
    step,
    images,
    onProgress,
    shouldCancel,
    { resume = null, journalAt = null, lostGpu = { vramLimit: null } },
  ) {
    let settings = step.settings
    const tRun = performance.now()
    const requested = journalSettings(structuredClone(toRaw(settings)))
    bumpGeneration()
    // Same merge as matchPair so this function's own settings reads (and its
    // matchPair calls) all draw from the single source of truth.
    settings = applyTuningOverrides('match', { ...MATCH_DEFAULTS, ...MATCH_TUNING, ...settings }, (msg) =>
      log(msg, 'warn', 'Matching'),
    )
    // The project type sizes the subset gate's sample (subsetGateSceneScale). A caller's
    // own value wins.
    if (settings.sceneType === undefined) settings = { ...settings, sceneType: projects.currentSceneType ?? null }
    // The page's descriptor cache takes at most half the allowance: a smaller one reads
    // more from disk and gives the same matches.
    settings = { ...settings, descCacheMiB: descCacheMiBFor(settings.descCacheMiB, step.ramBytes) }
    const gateSceneScale = subsetGateSceneScale(settings.sceneType)
    // The rescue's sample, relative to this project's own pre-test sample.
    const rescueScale = (settings.subsetGateRescueScale ?? 4) / gateSceneScale
    // The COUNT gates, never resident keypoints (they load per pair on demand).
    const ready = images.filter((img) => img.kpStatus === 'done' && (img.kpCount ?? 0) > 0)
    const strategy = settings.strategy ?? 'exhaustive'

    // The gate rescue and bridge repair that may follow the pair pass each get a part of
    // the bar of their own, so it keeps moving and the dialog keeps its time estimate
    // through them (core/features/matchProgress.js).
    const canRescue =
      (settings.subsetGateRescueDegree ?? 0) > 0 &&
      settings.subsetGate !== false &&
      settings.matcher !== 'lightglue' &&
      settings.matcher !== 'flexglue' &&
      !settings._skipSubsetGate
    const bridgeRounds = settings.repairSplits === false ? 0 : (settings.bridgeRounds ?? 1)
    // Whether detecting the gaps again at full size can follow bridge repair: some SIFT
    // images were detected under gapMaxScale of their size. A run on a selection never
    // starts one (that run is how it matches its photos again).
    const gapPossible =
      settings.gapRedetect !== false &&
      bridgeRounds > 0 &&
      !settings.onlyIds?.length &&
      settings.matcher !== 'lightglue' &&
      ready.some((im) => (im.detector ?? 'sift') === 'sift' && (im.detectScale ?? 1) < settings.gapMaxScale)
    // Whether the photos of pieces still apart can be looked at for a turn: learned
    // features only (SIFT turns with the photo), not on a selection (that run is how it
    // matches turned photos again).
    const turnPossible =
      settings.turnSearch !== false &&
      bridgeRounds > 0 &&
      !settings.onlyIds?.length &&
      ready.some((im) => learnedDetector(im.detector))
    // The progress dialog's step list (core/runSteps.js matchSteps): every pass that can
    // run here, sent with the first report, the search for similar photos when it runs.
    const runSteps = (retrieval) =>
      matchSteps({ retrieval, rescue: canRescue, bridge: bridgeRounds > 0, gap: gapPossible, turn: turnPossible })

    journalAt ??= journalIn(projects.currentProjectId)
    // A stopped run that waited for a GPU after lost devices goes on waiting (gpuMatchRun.js),
    // where the run does continue it, and the journal says so for as long as the run does.
    const takeWait = (stopped) => {
      if (!stopped.gpuAway || !settings.useGpu) return
      Object.assign(lostGpu, { away: true, resumed: true })
      lostGpu.vramLimit ??= stopped.vramLimit ?? null
    }
    const saveJournal = holdingWrites(
      (j) => journalAt.save({ ...j, gpuAway: lostGpu.away || undefined }),
      settings._holdAt,
    )
    // A checkpoint that cannot be saved: said once a run (a stopped run then starts over).
    let journalWarned = false
    const journalFailed = (err) => {
      if (journalWarned) return
      journalWarned = true
      log(
        `Saving the matching checkpoint failed: ${err?.message ?? err}; a stopped run will start over`,
        'warn',
        'Matching',
      )
    }
    // The photos of the run once some were `changed`: one of those can lack its features now.
    const readyWith = (changed) => {
      const known = new Set([...ready.map((im) => im.uuid), ...changed])
      return images.filter((im) => known.has(im.uuid))
    }
    // The passes after the run detect some photos again and match them again. They get a key
    // of their own, without the features of the photos they `changed`.
    const passesKey = (changed) => {
      const again = new Set(changed)
      return journalKey({
        images: readyWith(changed).map((im) =>
          again.has(im.uuid) ? [im.uuid] : [im.uuid, im.featuresId ?? im.kpCount, im.detector ?? 'sift'],
        ),
        settings: requested,
      })
    }
    const passes = {
      lostGpu,
      images,
      settings,
      requested,
      saveJournal,
      journalAt,
      journalFailed,
      passesKey,
      onProgress,
      shouldCancel,
    }
    if (resume?.again && projects.isPersisting) {
      const { key, changed } = resume.again
      const verdict = canContinue({ key }, passesKey(changed))
      if (verdict.ok) {
        takeWait(resume)
        onProgress?.(0, 0, undefined, 0, `${resume.again.pass}-detect`, runSteps(false))
        const previous = matchRun.value
        matchRun.value = resume.record ?? null
        return repairPhotos({
          ...passes,
          ready: readyWith(changed),
          journal: structuredClone(resume),
          previous,
          uncounted: resume.uncounted,
          gapPossible,
          turnPossible,
          barAt: 0,
        })
      }
      log(`The stopped run cannot continue (${verdict.why}); starting again`, 'warn', 'Matching')
      resume = null
    }

    // LightGlue's weights are trained per detector (SIFT, SuperPoint 256-d, DISK and
    // ALIKED 128-d): refuse a mix, which would silently produce garbage.
    if (settings.matcher === 'lightglue') {
      const lg = lightGlueModelFor(ready)
      if (!lg.ok) {
        const names = lg.bad.map((im) => `"${im.name}" (${im.detector ?? 'sift'}/${im.descDim ?? 128}-d)`)
        const shown = names.slice(0, 5).join(', ')
        const more = names.length > 5 ? `, +${names.length - 5} more` : ''
        log(
          `${lg.reason}, but ${lg.bad.length} of ` +
            `${pluralize(ready.length, 'image')} ${lg.bad.length === 1 ? 'is' : 'are'} not: ${shown}${more} — re-detect these (Overwrite mode), ` +
            'or switch the matcher to brute-force.',
          'error',
          'Matching',
        )
        return
      }
      // Fetch the matching LightGlue weights (with consent) before dispatching.
      if (!(await useModelsStore().ensureReady([lg.modelId]))) {
        log('Matching cancelled — the LightGlue model is not available.', 'warn', 'Matching')
        return
      }
    }
    // FlexGlue runs on WebGPU only (core/features/flexglue.js), with its image features
    // model (which the user supplies) and the matcher of the chosen depth.
    if (settings.matcher === 'flexglue') {
      if ((await resolveBackend()) !== 'webgpu') {
        log(
          'FlexGlue needs WebGPU in Chrome or Edge on a computer with a GPU, and none was found here — use another matcher',
          'error',
          'Matching',
        )
        return
      }
      if (!(await useModelsStore().ensureReady(flexGlueModelIds(settings.fgDepth)))) {
        log('Matching cancelled — the FlexGlue models are not available.', 'warn', 'Matching')
        return
      }
    }

    // The descriptors a pass is about to read, made again where they were deleted: called
    // before the pass touches a pair, since a pair without them would lose its result to
    // an error. → false when the pass cannot run (cancelled, or logged why).
    const haveDescriptors = async (photos) => {
      const remade = await useImagesStore().restoreDescriptors([...new Set(photos)], {
        budget: budgetWithin(settings),
        shouldCancel,
        onProgress: (k, n, label) => onProgress?.(k, n, label, 0),
      })
      return !remade.cancelled && !remade.failed.length
    }
    // FlexGlue reads keypoints and pixels alone (pairMatch.js).
    const canMatch = async (list) => settings.matcher === 'flexglue' || haveDescriptors(list.flat())

    // Each image with the `k` that look most like it (stores/matching/retrievalRun.js),
    // before any pair is matched: Similar images, and Sequential ▸ Find revisits.
    let retrievalRan = false // the step list names the search when it ran
    const similarPairs = async (k, extra = 0) => {
      // The run ends here either way; why is in the log.
      if (!(await haveDescriptors(ready))) return { cancelled: true }
      retrievalRan = true
      return selectRetrievalPairs(ready, {
        neighbors: k,
        extra,
        loadDescriptors: descriptorLoader({
          projectId: projects.currentProjectId,
          persisting: projects.isPersisting,
        }),
        log,
        isCancelled: () => !!shouldCancel?.(),
        onProgress: (f) =>
          onProgress?.(0, 0, msg('progress.label.retrievalPct', { f }), 0, 'retrieval', runSteps(true)),
      })
    }
    let pairs = []
    if (strategy === 'sequential') {
      pairs = sequentialPairs(ready, {
        overlap: settings.sequentialOverlap,
        loopClosure: settings.sequentialLoopClosure,
      })
      log(
        `Sequential pairing: each image ↔ next ${settings.sequentialOverlap} in capture order` +
          `${settings.sequentialLoopClosure ? ', with end-to-start loop closure' : ''}` +
          ` — ${pluralize(pairs.length, 'pair')}`,
        'info',
        'Matching',
      )
      if (settings.sequentialRevisits) {
        const k = RETRIEVAL_TUNING.revisitNeighbors
        const found = await similarPairs(k)
        if (found.cancelled) return { cancelled: true }
        const have = new Set(pairs.map(([a, b]) => pairId(a.uuid, b.uuid)))
        const added = found.pairs.filter(([a, b]) => !have.has(pairId(a.uuid, b.uuid)))
        pairs = [...pairs, ...added]
        log(
          `Find revisits: each image ↔ its ${k} most similar adds ${pluralize(added.length, 'pair')} outside the ` +
            `capture-order window (${found.seconds.toFixed(1)} s)`,
          'info',
          'Matching',
        )
      }
    } else if (strategy === 'retrieval') {
      const k = settings.retrievalNeighbors
      const extra = spreadExtras(k)
      const found = await similarPairs(k, extra)
      if (found.cancelled) return { cancelled: true }
      pairs = found.pairs
      const all = (ready.length * (ready.length - 1)) / 2
      log(
        `Similar images: each image ↔ its ${k} most similar${extra > 0 ? ` + up to ${extra} spread over the scene` : ''} — ` +
          `${pluralize(pairs.length, 'pair')} ` +
          `(${((100 * pairs.length) / Math.max(1, all)).toFixed(1)} % of ${all}), ${found.seconds.toFixed(1)} s`,
        'info',
        'Matching',
      )
    } else {
      for (let i = 0; i < ready.length; i++) for (let j = i + 1; j < ready.length; j++) pairs.push([ready[i], ready[j]])
    }

    // Preselection: prune the exhaustive set to pairs that plausibly overlap, so an
    // ordered block costs far less than O(N²). Two evidence sources — camera
    // proximity (imported poses) or ground overlap (image footprints). A pair with
    // an endpoint the chosen method can't judge is kept (never silently dropped).
    // Whether preselection actually pruned pairs (a requested preselect can fall
    // back to exhaustive when too few images carry footprints/positions — in that
    // case the subset gate must still run, as no overlap prefilter happened).
    //
    // Sequential pairing counts as an overlap prefilter for exactly the same reason
    // camera-proximity preselection does: it has ALREADY decided which pairs
    // plausibly overlap, using capture order. Running the subset gate on top of it
    // only removes chain links — and a sequential chain has no redundancy, so a
    // false veto severs the graph outright. Measured on the 128-image building set
    // (2026-07-25): 542 of 1280 sequential pairs gated, match graph split into 2
    // components (largest 85/128), 101 images left with zero correspondences to the
    // registered set. The gate's threshold is calibrated against strongly-overlapping
    // pairs; the weak links a chain depends on expect well under one subset putative.
    // Similar images is one too: retrieval chose each image's likeliest partners.
    let overlapPrefiltered = strategy === 'sequential' || strategy === 'retrieval'
    if (strategy === 'preselect') {
      const method = settings.preselectMethod ?? 'position'
      if (method === 'footprint') {
        const rings = footprintRingsByUuid(ready)
        if (rings.size < 2) {
          log('Preselection: fewer than 2 images have footprints — matching exhaustively instead', 'warn', 'Matching')
        } else {
          const keep = preselectByFootprintOverlap(
            [...rings].map(([uuid, ring]) => ({ uuid, ring })),
            { minOverlap: (settings.minOverlap ?? 30) / 100 },
          )
          const before = pairs.length
          pairs = pairs.filter(([a, b]) =>
            rings.has(a.uuid) && rings.has(b.uuid) ? keep.has(pairId(a.uuid, b.uuid)) : true,
          )
          overlapPrefiltered = true
          log(
            `Preselection: ${pairs.length}/${pluralize(before, 'pair')} kept, ${before - pairs.length} skipped ` +
              `(footprint overlap ≥ ${settings.minOverlap ?? 30}%)`,
            'info',
            'Matching',
          )
        }
      } else {
        const pos = positionsByUuid(ready)
        if (pos.size < 2) {
          log(
            'Preselection: fewer than 2 images have camera positions — matching exhaustively instead',
            'warn',
            'Matching',
          )
        } else {
          const keep = preselectPairs(
            [...pos].map(([uuid, p]) => ({ uuid, pos: p })),
            { maxNeighbors: settings.maxNeighbors },
          )
          const before = pairs.length
          pairs = pairs.filter(([a, b]) =>
            pos.has(a.uuid) && pos.has(b.uuid) ? keep.has(pairId(a.uuid, b.uuid)) : true,
          )
          overlapPrefiltered = true
          log(
            `Preselection: ${pairs.length}/${pluralize(before, 'pair')} kept, ${before - pairs.length} skipped ` +
              `(camera proximity, ≤${settings.maxNeighbors} neighbours)`,
            'info',
            'Matching',
          )
        }
      }
    }

    // A multispectral rig: across captures only the reference band is matched (as the
    // strategy chose its pairs), and each other band with its own capture's reference
    // image, which ties every band into the reference band's tracks (core/sensors/rig.js).
    const rigs = findRigs(ready.filter(isImageEnabled))
    if (rigs.length) {
      for (const rig of rigs) log(`Camera rig — ${rigSummary(rig)}`, 'info', 'Matching')
      const before = pairs.length
      const { kept, added } = rigPairs(pairs, rigMembership(rigs), ready)
      const have = new Set(kept.map(([a, b]) => pairId(a.uuid, b.uuid)))
      pairs = [...kept, ...added.filter(([a, b]) => !have.has(pairId(a.uuid, b.uuid)))]
      log(
        `Rig pairing: ${kept.length} of ${pluralize(before, 'pair')} kept (reference band across captures, ` +
          `photos outside the rig), plus ${pluralize(added.length, 'pair')} of each band with its capture's reference`,
        'info',
        'Matching',
      )
    }

    // `onlyIds` (the sidebar's Match features… on a selection): the pairs with one of
    // those images, out of what the strategy chose.
    if (settings.onlyIds?.length) {
      const only = new Set(settings.onlyIds)
      const before = pairs.length
      pairs = pairs.filter(([a, b]) => only.has(a.id) || only.has(b.id))
      log(
        `${pluralize(pairs.length, 'pair')} of ${before} with one of the ${pluralize(only.size, 'selected image')}`,
        'info',
        'Matching',
      )
    }
    if (pairs.length === 0) {
      log('No image pairs to match — it needs 2 or more images with keypoints', 'warn', 'Matching')
      return { matched: 0, failed: 0 }
    }
    // A pair that keeps its result (Match only new pairs) reads nothing here.
    const keepsResult = ([a, b]) =>
      !!settings.onlyNewPairs && matchStore.value.get(pairId(a.uuid, b.uuid))?.status === 'done'
    if (!(await canMatch(pairs.filter((pair) => !keepsResult(pair))))) return { cancelled: !!shouldCancel?.() }

    // Two per-run reasons to bypass the subset gate, both properties of the run rather
    // than of any one pair:
    //  • the pair set was ALREADY chosen for overlap — by preselection (camera
    //    proximity / footprints) or by capture order (sequential) — so the gate can
    //    only add false negatives. It vetoed 52% of preselected pairs on a low-keypoint
    //    aerial block, and 42% of sequential pairs on the 128-image building set;
    //  • too few pairs for the saving to exist — the gate skips O(Na·Nb) work, which is
    //    worth a false-negative risk across hundreds of pairs and worth nothing across a
    //    handful, where a single wrong veto can sever the match graph.
    const gateApplies =
      settings.subsetGate !== false && settings.matcher !== 'lightglue' && settings.matcher !== 'flexglue'
    let skipSubsetGate = false
    if (gateApplies && overlapPrefiltered) {
      skipSubsetGate = true
      log(
        `Subset gate disabled: ${{ sequential: 'capture order is', retrieval: 'image similarity is' }[strategy] ?? 'preselection is'}` +
          ' the overlap prefilter',
        'info',
        'Matching',
      )
    } else if (gateApplies && pairs.length < settings.subsetGateMinPairs) {
      skipSubsetGate = true
      log(
        `Subset gate disabled: only ${pluralize(pairs.length, 'pair')} (< ${settings.subsetGateMinPairs}) ` +
          '— matching them in full is cheap, and a wrong veto could sever the match graph',
        'info',
        'Matching',
      )
    }
    settings = { ...settings, _skipSubsetGate: skipSubsetGate }
    if (gateApplies && !skipSubsetGate) {
      const pct = Math.round(SUBSET_GATE_SIZE_DEFAULTS.fraction * gateSceneScale * 100)
      log(
        `Subset gate: each pair is first matched on ${pct} % of each photo's keypoints (at least ` +
          `${Math.max(SUBSET_GATE_SIZE_DEFAULTS.minSize * gateSceneScale, settings.subsetGateSize ?? 0).toLocaleString('en')}, at most ` +
          `${(SUBSET_GATE_SIZE_DEFAULTS.maxSize * gateSceneScale).toLocaleString('en')}) and matched in full with ` +
          `${settings.subsetGateThreshold} or more matches` +
          (gateSceneScale > 1
            ? ': twice the sample of an object project, for the side-lap pairs of an aerial block'
            : ''),
        'info',
        'Matching',
      )
    }

    // LightGlue is pinned to worker 0 and its ORT session is not reentrant (two
    // concurrent session.run() on one wasm session deadlock — the old 7-way freeze).
    // Parallel drain loops would all pile onto worker 0 and wedge it, so dispatch
    // LightGlue serially; serial also keeps the progress bar honest. FlexGlue likewise
    // (worker 0, one GPU). Brute-force keeps the full pool (each matchPair issues its
    // own pool worker calls).
    const flexglue = settings.matcher === 'flexglue'
    let concurrency = settings.matcher === 'lightglue' || flexglue ? 1 : Math.max(1, Math.min(POOL_SIZE, pairs.length))
    // Log the descriptor-matching knobs so a run's settings are auditable — in
    // particular whether cross-check (mutual nearest neighbour) is active, which
    // otherwise leaves no trace in the console yet meaningfully changes putatives.
    const crossCheck = settings.crossCheck
    const lightglue = settings.matcher === 'lightglue'
    log(
      `${pluralize(pairs.length, 'pair')} — ${strategy}${concurrency > 1 ? `, ${concurrency}× parallel` : ''}` +
        `; matcher ${
          lightglue
            ? `LightGlue (learned, for ${detectorLabel(ready[0]?.detector ?? 'sift')})`
            : flexglue
              ? `FlexGlue (learned, ${settings.fgDepth === 'fast' ? 'Fast: 5 layers' : 'Full: 9 layers'}, up to ` +
                `${en(settings.fgMaxKeypoints)} keypoints a photo, on WebGPU)`
              : 'brute-force'
        }` +
        `${lightglue || flexglue ? '' : `, cross-check ${crossCheck ? 'on (mutual nearest neighbours)' : 'off'}, ratio ${settings.ratioThreshold}`}` +
        `; descriptors cached up to ${en(settings.descCacheMiB)} MiB in the page, the image used furthest ahead going first`,
      'info',
      'Matching',
    )
    // Report the detection-scale correction once per run at info level (the
    // per-pair resolved value is debug). Built over the images actually taking
    // part, so it describes this run rather than the project.
    let resolvedRansacPx = null
    if (settings.geometricVerification !== false) {
      const runCtx = buildScaleContext(ready)
      resolvedRansacPx = resolveScaledPx(settings.ransacThreshPx, runCtx)
      if (runCtx.factor !== 1 || runCtx.mixed) {
        log(
          describeScaleContext(runCtx, `RANSAC threshold (${settings.ransacThreshPx} px at detection size)`),
          runCtx.clamped ? 'warn' : 'info',
          'Matching',
        )
      }
    }
    let done = 0
    const pairSpan = [0, pairPassEnd({ rescue: canRescue, bridgeRounds, postShare: settings.progressPostShare })]
    let barAt = 0
    // The progress dialog's step list (core/runSteps.js matchSteps), sent with the pair
    // pass's first report: only the passes that can run here. A run on a selection inside
    // another (Detect gaps again, turned photos) reports through its caller, which keeps
    // the outer list.
    let steps = runSteps(retrievalRan)
    const progress = (k, n, span, label, phase) => {
      processors.units(k, n)
      barAt = Math.max(barAt, spanFraction(span, k, n))
      onProgress?.(k, n, label, barAt, phase, steps ?? undefined)
      steps = null
    }
    // Tally this run's outcomes for the completion summary. Skipped = too few raw
    // matches to bother verifying; rejected = verified but failed the count/ratio
    // gate; matched = kept (with ≥1 inlier).
    const stats = noOutcomes()
    // Which pairs have an outcome of this run (`settled`), and which failed without one
    // (`failed`): a pair keeps its earlier matches when it fails, so the store does not
    // tell. `retried` are those whose first outcome left the counts for a second try.
    // `worse`: matched again with a worse result than the earlier one, which they keep.
    const settled = new Set(),
      failed = new Set(),
      retried = new Set(),
      worse = new Set()
    const tally = (pid, entry) => {
      processors.pair(entry)
      // Removed while it was matched: it counts for nothing.
      if (!matchStore.value.has(pid)) {
        for (const list of [settled, failed, retried]) list.delete(pid)
        return
      }
      if (entry.status !== 'done') {
        // A second try that failed: the pair keeps its first outcome, counted again.
        const first = retried.delete(pid) ? matchStore.value.get(pid) : null
        if (first?.status === 'done') count(first, 1)
        else {
          settled.delete(pid)
          failed.add(pid)
        }
        return
      }
      retried.delete(pid)
      failed.delete(pid)
      settled.add(pid)
      count(entry, 1)
    }
    // A pair matched again (gate rescue, bridge repair) leaves its first outcome's count first.
    // → whether it had one of this run
    const untally = (pid, entry) => {
      if (entry?.status !== 'done' || !settled.has(pid)) return false
      retried.add(pid)
      count(entry, -1)
      return true
    }
    // A pair that keeps an earlier run's matches after all, uncounted (untally): it did worse here.
    const disown = (pid) => {
      retried.delete(pid)
      settled.delete(pid)
      failed.delete(pid)
      worse.add(pid)
    }
    // Count an outcome in (`by` 1), or out again (-1).
    const count = (entry, by) => countOutcome(stats, entry, by)
    const tallyKept = (pid, entry) => tally(pid, completeOutcome(entry, settings))

    // A stopped run continues only on the same images and features, dialog settings and the
    // pairs they selected.
    const key = journalKey({
      images: ready.map((im) => [im.uuid, im.featuresId ?? im.kpCount, im.detector ?? 'sift']),
      settings: requested,
      pairs: journalKey(pairs.map(([a, b]) => pairId(a.uuid, b.uuid))),
    })
    let journal = null
    if (resume && projects.isPersisting) {
      const verdict = canContinue(resume, key)
      if (verdict.ok) takeWait((journal = structuredClone(resume)))
      else log(`The stopped run cannot continue (${verdict.why}); starting again`, 'warn', 'Matching')
    }

    // Which processor brute force takes (core/computeDecision.js): the decision as the run
    // goes, for its last line. Nothing of it is kept for another run. `lanes`, the pairs that
    // the CPU matches side by side; `gpuPairs`, those in flight with the GPU.
    let choice = null,
      lanes = 1,
      gpuPairs = 1
    const decided = () =>
      choice && { ...choice, ...(choice.backend === CPU ? { workers: lanes } : { workers: 1, batch: gpuPairs }) }
    // A matching run that has lost a device is not weighed: the GPU would not be the same.
    const hadLoss = !!(lostGpu.away || lostGpu.returned || (lostGpu.vramLimit ?? journal?.vramLimit))
    // Why the run has no GPU, as the decision function names it.
    const leftFor = (cause) =>
      ({ 'too-small': REASONS.gpuTooSmall, 'no-adapter': REASONS.noGpu })[cause] ?? REASONS.gpuFailed
    // How many pairs each processor matched, and what is said when the run leaves the GPU.
    const processors = createMatchProcessors({
      matcher: lightglue ? 'lightglue' : flexglue ? 'flexglue' : 'bruteforce',
      log,
      results: () => pairs.map(outcomeOf),
      before: journal?.sides,
      // (With the GPU more pairs are in flight than the CPU has workers for.)
      inFlight: () => Math.min(concurrency, POOL_SIZE),
      stopping: () => !!shouldCancel?.(),
      decision: decided,
    })
    // WebGPU brute-force (Settings ▸ Compute "Use GPU"): one router per run, which
    // validates against WASM on the first pair and falls back per pair. LightGlue
    // and FlexGlue have their own GPU path (ORT WebGPU EP) and never come through here.
    const gpuRequested = !lightglue && !flexglue && !!settings.useGpu
    // The most one image brings to the GPU: stored SIFT is bytes, the others floats.
    const sift = ready.every((im) => (im.detector ?? 'sift') === 'sift')
    const largest = {
      keypoints: ready.reduce((m, im) => Math.max(m, im.kpCount), 0),
      dim: sift ? 128 : 256,
      packed: sift,
    }
    // The GPU matches pairs faster than the pool verifies them, and some browsers answer
    // each GPU read on a timer: more pairs in flight, so that it always has work queued.
    const gpuInFlight = Math.min(pairs.length, Math.max(concurrency, settings.gpuPairsInFlight ?? 0))
    const ramPlan = (wanted, onGpu) =>
      matchingConcurrency(ready, {
        wanted,
        cacheBytes: settings.descCacheMiB * 2 ** 20,
        roomBytes: step.ramBytes,
        orderPairs: onGpu ? pairs.length : 0,
      })
    // The work of the run in multiply-adds, and what the flags say of it.
    const flags = applyTuningOverrides('compute', COMPUTE_TUNING, (m) => log(m, 'info', 'Matching'))
    const forced = FORCED[flags.force.match] ?? null
    let work = null
    if (!lightglue && !flexglue) {
      lanes = ramPlan(concurrency, false).concurrency
      const units = pairs.reduce((n, [a, b]) => n + a.kpCount * b.kpCount * largest.dim, 0)
      work = { units, equalResults: true, stays: GPU, switchMargin: flags.switchMargin }
      const processors = gpuRequested ? [GPU, CPU] : [CPU]
      choice = decide('match', { ...work, processors }, null, { forced })
      // A run inside the matching run goes where that was weighed to.
      if (gpuRequested && !forced && lostGpu.weighed === CPU)
        choice = { ...choice, backend: CPU, reason: REASONS.cpuFaster, adapter: lostGpu.adapter }
    }
    const askGpu = gpuRequested && choice?.backend !== CPU
    // The check of the first pairs runs on the CPU while the GPU's answers wait for it, and it
    // is timed: the CPU's code has to be ready by then.
    if (askGpu) warmMatcher({ avoidWorker: GPU_MATCH_WORKER }).catch(() => {})
    const gpuLimits = askGpu
      ? await createGpuRunLimits({
          useGpu: true,
          worker: GPU_MATCH_WORKER,
          again: !!lostGpu.away,
          log: (msg, level) => log(msg, level, 'Matching'),
          source: 'Matching',
        })
      : null
    // A continued run keeps the limit its lost device left, and a run inside another that one's.
    gpuLimits?.keep(journal?.vramLimit)
    gpuLimits?.keep(lostGpu.vramLimit)
    if ((lightglue || flexglue) && settings.useGpu && (await hasWebGpu()))
      sayNoGpuPlan(lightglue ? 'LightGlue' : 'FlexGlue', { log, source: 'Matching' })
    const cacheBudgetBytes = settings.gpuDescCacheMiB * 2 ** 20
    if (gpuLimits?.limits) {
      gpuLimits.leave(step.gpuRoom(ramPlan(gpuInFlight, true).bytes))
      // The worker plans the same: here a measured size is confirmed before it means the CPU.
      await gpuLimits.plan((limits) => planMatchVram({ ...largest, cacheBytes: cacheBudgetBytes, limits }))
    }
    let refused = null // why the run gets no GPU
    // Weighed once in a matching run, after its check; not where the processor is forced, nor
    // after a lost device, nor with a pool of one worker, which has none beside the GPU's.
    const weighs = askGpu && !forced && !hadLoss && !lostGpu.weighed && POOL_SIZE > 1
    // One worker's speed counts for no more workers than the computer has cores, taken as
    // half of its threads: the two threads of a core do not match twice as fast, and a CPU
    // that is understated only leaves the run on the GPU.
    const counted = Math.min(lanes, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2)))
    const weigh = ({ checks, answers }) => {
      const { matchSampleMs: minMs, matchMinAnswers: minAnswers, matchMinSpanMs: minSpanMs } = flags
      const rates = rateOfChecks({ checks, answers, lanes: counted, minMs, minAnswers, minSpanMs })
      if (!rates) return null
      const next = decideAfterCheck('match', work, { rates: { match: rateEntry(rates) } }, {}, GPU)
      choice = { ...next, adapter: choice.adapter }
      // For the runs inside this one.
      Object.assign(lostGpu, { weighed: next.backend, adapter: choice.adapter })
      const perS = ({ rate }) => (rate / 1e9).toLocaleString('en', { maximumSignificantDigits: 3 })
      log(
        `Weighed on the first pairs, billion multiply-adds a second: GPU ${perS(rates.gpu)}, CPU ` +
          `${perS(rates.cpu)} counted for ${pluralize(counted, 'worker')}; the pairs left on the ` +
          `${next.backend === GPU ? 'GPU' : 'CPU'} (reason ${next.reason})`,
        'info',
        'Matching',
      )
      return next.backend
    }
    const gpuRun = askGpu
      ? await createGpuMatchRun({
          limits: gpuLimits.limits,
          largest,
          onLoss: (loss) => {
            gpuLimits.lost(loss)
            lostGpu.vramLimit = loss.vramBytes ?? lostGpu.vramLimit
          },
          lostGpu,
          careful: gpuLimits.careful,
          onLeftOut: () => gpuLimits.leftOut(),
          // The choice follows the GPU; a run weighed to the CPU keeps that reason.
          onLeft: (cause, returns) => {
            if (lostGpu.weighed !== CPU) choice = { ...choice, backend: CPU, reason: leftFor(cause) }
            processors.leave(cause, returns)
          },
          onBack: (init) => {
            if (lostGpu.weighed !== CPU)
              choice = { ...choice, backend: GPU, reason: REASONS.gpuBack, adapter: init.adapter }
            processors.back()
            reserveFor({ step: 'match', vramBytes: init.plannedBytes })
          },
          onRefused: (cause) => (refused = cause),
          onWeigh: weighs ? weigh : null,
          queued: counted,
          client: {
            begin: matchGpuBegin,
            end: matchGpuEnd,
            gpuMatch: matchDescriptorsGpu,
            // After a move by the weighing the GPU's worker matches too.
            cpuMatch: (a, b, o, { moved, ...hooks }) =>
              matchDescriptors(a, b, o, { ...hooks, avoidWorker: moved ? undefined : GPU_MATCH_WORKER }),
          },
          log: (msg, level, opts) => log(msg, level, 'Matching', opts),
          cacheBudgetBytes,
          shouldCancel: () => !!shouldCancel?.(),
        })
      : null
    reserveFor({ step: 'match', vramBytes: gpuRun?.plannedBytes })
    // The GPU that the run has, or why it has none.
    if (gpuRun) choice = { ...choice, adapter: gpuRun.adapter }
    else if (askGpu) choice = { ...choice, backend: CPU, reason: leftFor(refused) }
    if (gpuRun && gpuInFlight > concurrency) {
      log(
        `GPU matching: ${en(gpuInFlight)} image pairs in flight, so the GPU has work queued while ${en(POOL_SIZE)} CPU workers verify`,
        'info',
        'Matching',
      )
      concurrency = gpuInFlight
    }
    gpuPairs = concurrency
    // A learned matcher's own memory is not known before it runs: it keeps the whole
    // allowance reserved.
    if (!lightglue && !flexglue) {
      const plan = ramPlan(concurrency, !!gpuRun)
      if (plan.concurrency < concurrency)
        log(
          `${pluralize(plan.concurrency, 'image pair')} at once instead of ${en(concurrency)}, within the memory ` +
            `the step may use (${formatBytes(step.ramBytes)}); the matches are the same`,
          'info',
          'Matching',
        )
      concurrency = plan.concurrency
      step.reserve(plan.bytes)
      gpuPairs = concurrency
    }
    if (gpuRequested && !askGpu) {
      const why = forced ? 'as compute.force.match says' : 'as the matching run was weighed'
      log(`Backend = WASM (CPU), ${why} (reason ${choice.reason})`, 'info', 'Matching')
    } else if (!lightglue && !flexglue && !gpuRun) {
      const gpuHint = (await hasWebGpu())
        ? 'enable "Use GPU" in Settings ▸ Compute for the WebGPU matcher'
        : 'the WebGPU matcher needs a GPU, and none was found here'
      log(`Backend = WASM (CPU)${gpuRequested ? '' : ` — ${gpuHint}`}`, 'info', 'Matching')
      if (refused) processors.refused(refused)
    }

    // The run journal (core/runJournal.js): during the pair loop the matches are saved
    // every MATCH_TUNING.journalIntervalMs and the journal lists the pairs that save
    // holds, so a tab that dies loses at most that much.
    // Pairs a continued run keeps: those its last save held, or all once the loop was done.
    // Only those with a stored result: a pair that errored or was cancelled in flight
    // has none, whatever an older journal listed, and is matched again. One that failed
    // while an earlier run's matches were in its place is listed (`failed`).
    const isDone = (i) => matchStore.value.get(pairId(pairs[i][0].uuid, pairs[i][1].uuid))?.status === 'done'
    const failedBefore = new Set(journal?.failed ?? [])
    const kept = new Set(
      (journal
        ? journal.phase === 'pairs'
          ? journal.done
          : pairs.map((_, i) => i).filter((i) => !failedBefore.has(i))
        : []
      ).filter(isDone),
    )
    // Match only new pairs: a pair with a result keeps it (re-detecting an image removes
    // its pairs' results, so a kept one belongs to the current features).
    let keptAsMatched = 0
    if (settings.onlyNewPairs) {
      pairs.forEach(([a, b], i) => {
        if (!kept.has(i) && keepsResult([a, b])) {
          kept.add(i)
          keptAsMatched++
        }
      })
      log(
        `Only new pairs — ${pluralize(keptAsMatched, 'pair')} already matched keep their result, ` +
          `${pluralize(pairs.length - kept.size, 'pair')} to match`,
        'info',
        'Matching',
      )
    }
    // The run's pairs in the order of its list, behind the ones that were in front of them
    // when it first started: a continued run leaves the store in the order of one that never
    // stopped. The pairs that bridge repair had added to it come last, as they did then.
    const listed = pairs.map(([a, b]) => pairId(a.uuid, b.uuid))
    const added = (journal?.bridge ?? []).flatMap((plan) =>
      plan.pairs.filter((p) => p.source === 'new').map((p) => pairId(p.idA, p.idB)),
    )
    const before = placePairs(listed, journal?.before, added)
    const places = [...listed, ...added]
    if (projects.isPersisting) {
      journal ??= startJournal({ stage: 'match', key, settings: requested, total: pairs.length, phase: 'pairs' })
      journal.before = before
      await saveJournal(journal).catch(journalFailed)
    }
    if (kept.size) {
      if (kept.size > keptAsMatched)
        log(
          `Continuing the stopped run — ${pluralize(kept.size - keptAsMatched, 'pair')} of ${pairs.length} already matched`,
          'info',
          'Matching',
        )
      for (const i of kept) {
        const [a, b] = pairs[i]
        const pid = pairId(a.uuid, b.uuid)
        const entry = matchStore.value.get(pid)
        if (!entry) continue
        // (Only new pairs: a result of another run has no processor in this one.)
        keepSide(entry, journal?.sides?.[i])
        tallyKept(pid, entry)
      }
      done = kept.size
      progress(done, pairs.length, pairSpan, undefined, 'pairs')
    }
    // A limit a lost device lowers is written at once, past a checkpoint under way.
    gpuLimits?.keep(journal?.vramLimit, (vramBytes) => {
      if (!journal) return
      journal.vramLimit = vramBytes
      Promise.resolve(checkpointing)
        .then(() => saveJournal({ ...journal, updatedAt: new Date().toISOString() }))
        .catch(journalFailed)
    })
    const todo = pairs.map((_, i) => i).filter((i) => !kept.has(i))
    const finished = [...kept]
    let lastSaveAt = performance.now(),
      saveMs = 0,
      checkpointing = null
    const intervalMs = settings._journalMs ?? MATCH_TUNING.journalIntervalMs
    // Save what is matched and record it, at most once per interval (and never more
    // often than ten times the last save took); an interval of 0 saves after every pair.
    const checkpoint = () => {
      if (!journal || checkpointing) return
      if (intervalMs > 0 && performance.now() - lastSaveAt < Math.max(intervalMs, 10 * saveMs)) return
      const held = [...finished],
        sides = journalSides()
      const t0 = performance.now()
      touch()
      checkpointing = save()
        .then((committed) => {
          saveMs = performance.now() - t0
          lastSaveAt = performance.now()
          // The journal lists only what is on disk: a pair that was matched before, by other
          // settings, still has that result there.
          if (!committed) return
          log(
            `Checkpoint saved ${pluralize(held.length, 'pair')} in ${(saveMs / 1000).toFixed(2)} s`,
            'debug',
            'Matching',
          )
          Object.assign(journal, { done: held, sides })
          return saveJournal({ ...journal, updatedAt: new Date().toISOString() })
        })
        .catch(journalFailed)
        .finally(() => (checkpointing = null))
    }

    // Each image's descriptors load from OPFS once per run, and are released after its
    // last pair or under a byte budget (core/features/descriptorCache.js).
    const descCache = createDescriptorCache({
      pairs: todo.map((i) => pairs[i]),
      budgetBytes: settings.descCacheMiB * 2 ** 20,
    })
    // The GPU's own descriptor cache follows the same order (workers/gpu/matchGpu.js).
    gpuRun?.setPairOrder(todo.map((i) => pairs[i]))
    // Concurrency-limited dispatch: `concurrency` drain loops pull from a shared
    // cursor so up to POOL_SIZE pairs (gpuPairsInFlight with the GPU) are matched at
    // once (each matchPair issues its own pool worker calls). Cancellation is cooperative — stop pulling.
    let cursor = 0
    let cancelled = false
    let committed // the run's matches are on disk
    const drain = async () => {
      while (true) {
        if (cancelled || shouldCancel?.()) {
          cancelled = true
          return
        }
        const k = cursor++
        if (k >= todo.length) return
        const i = todo[k]
        const [a, b] = pairs[i]
        await matchPair(a, b, settings, tally, descCache, gpuRun)
        descCache.release(a.uuid)
        descCache.release(b.uuid)
        done++
        // A pair that errored, or that Cancel cut off, has no result of this run: the
        // journal must not list it, or Continue would skip it.
        if (settled.has(pairId(a.uuid, b.uuid))) finished.push(i)
        progress(done, pairs.length, pairSpan, undefined, 'pairs')
        checkpoint()
      }
    }
    // The pairs of the gate rescue, as places in `pairs`: `low`, those of a photo with too few
    // accepted pairs (`photos` of them), and `near`, those whose sample came close to the
    // threshold.
    const rescueDegree = settings.subsetGateRescueDegree ?? 0
    const nearMin = () =>
      (settings.subsetGateNearMiss ?? 0) > 0
        ? Math.ceil(settings.subsetGateNearMiss * settings.subsetGateThreshold)
        : Infinity
    // A pair's outcome of this run, or null: one that failed can have an earlier run's.
    const outcomeOf = ([a, b]) => {
      const pid = pairId(a.uuid, b.uuid)
      return settled.has(pid) ? (matchStore.value.get(pid) ?? null) : null
    }
    // Whether the gate stopped the pair and the larger test `by` did not see it yet. The
    // rescue's is the larger of the two, so it is done after the near misses' as well.
    const isUntested = (pair, by) => {
      const { gated, gatedAgain } = outcomeOf(pair) ?? {}
      return !!gated && gatedAgain !== 'low' && (by === 'low' || !gatedAgain)
    }
    // Which processor matched each pair of the list, for the journal: taken of the matches as
    // they are written, and recorded once they are on disk.
    const journalSides = () => sidesOf(pairs.map(outcomeOf))
    // The passes after the pair loop write no checkpoint: the journal follows each save of the
    // matches that comes while they run (a run saves them now and then, useMatchesStore.js).
    let following = false
    const followSaves = async () => {
      following = true
      for (;;) {
        const sides = await nextSaved(journalSides)
        if (!following) return
        if (sides === undefined) continue
        journal.sides = sides
        await saveJournal({ ...journal, updatedAt: new Date().toISOString() }).catch(journalFailed)
      }
    }
    const planRescue = () => {
      const degree = new Map()
      const bump = (u) => degree.set(u, (degree.get(u) ?? 0) + 1)
      for (const pair of pairs) {
        const e = outcomeOf(pair)
        if (e?.status !== 'done' || e.gated || !(e.inlierCount > 0)) continue
        for (const im of pair) bump(im.uuid)
      }
      const isLow = (im) => (degree.get(im.uuid) ?? 0) < rescueDegree
      const plan = { low: [], near: [], photos: 0 }
      const photos = new Set()
      pairs.forEach((pair, i) => {
        if (!isUntested(pair, 'low')) return
        const few = pair.filter(isLow)
        for (const im of few) photos.add(im.uuid)
        if (few.length) plan.low.push(i)
        else if (isUntested(pair, 'near') && (outcomeOf(pair).gateScore ?? 0) >= nearMin()) plan.near.push(i)
      })
      plan.photos = photos.size
      return plan
    }
    const runStarted = performance.now()
    const kpStats = () => useImagesStore().keypointCacheStats()
    const kpBefore = kpStats()
    let backendRecord = lightglue || flexglue ? null : { backend: 'wasm', gpuRequested }
    beginBatch()
    try {
      await Promise.all(Array.from({ length: concurrency }, drain))
      // The pair loop is done: save it, so a run that stops in the passes below continues
      // from here (they work on the loop's result, which is now on disk).
      if (journal && !cancelled && !shouldCancel?.() && journal.phase === 'pairs') {
        await checkpointing
        touch()
        if (await save()) {
          journal.phase = 'post'
          journal.done = []
          journal.sides = journalSides()
          journal.failed = pairs.flatMap((pair, i) => (outcomeOf(pair) ? [] : [i]))
          journal.rescue = canRescue ? planRescue() : null
          await saveJournal({ ...journal, updatedAt: new Date().toISOString() }).catch(journalFailed)
        }
      }
      if (journal?.phase === 'post') followSaves()
      // Gate rescue. The subset gate's sample count scales with the pair's TRUE match
      // count, so a real pair with a few hundred matches reads as ~0–2 sampled
      // putatives and is vetoed — the side-lap pairs of a film block. Iceland 1980
      // (125 scans, ~9600 kp): 7415/7750 pairs gated, 334 accepted (COLMAP verified
      // 746, half of them under 300 inliers); a 7-image strip hung off the block by
      // one pair and never registered. Images left with fewer than
      // subsetGateRescueDegree accepted pairs re-test their gated pairs on a
      // subsetGateRescueScale× larger sample; those that pass get the full match. Which
      // pairs these are follows from the pair loop's result, so the journal keeps them: the
      // pairs a stopped run had recovered already must not leave out the others. The result
      // of today is asked too, as a photo can have been detected again since. A pair is
      // tested again once, also over later runs that keep its result.
      const plans = !cancelled && !shouldCancel?.() && canRescue ? [planRescue(), journal?.rescue].filter(Boolean) : []
      const low = new Set(plans.flatMap((plan) => plan.low).filter((i) => isUntested(pairs[i], 'low')))
      const near = new Set(
        plans.flatMap((plan) => plan.near).filter((i) => !low.has(i) && isUntested(pairs[i], 'near')),
      )
      const rescueIds = [...low, ...near].sort((i, j) => i - j)
      const rescue = rescueIds.map((i) => pairs[i])
      if (rescue.length && (await canMatch(rescue))) {
        const nNear = near.size
        const nLow = Math.max(...plans.map((plan) => plan.photos))
        const before = { matched: stats.matched, weak: stats.weak }
        // Counted again by the rescue run.
        for (const pair of rescue) untally(pairId(pair[0].uuid, pair[1].uuid), outcomeOf(pair))
        log(
          `Gate rescue — ${pluralize(nLow, 'image')} under ${pluralize(rescueDegree, 'accepted pair')}; re-testing their ` +
            `${pluralize(rescue.length - nNear, 'gated pair')} on a ${rescueScale}× larger sample` +
            (nNear
              ? `, and ${pluralize(nNear, 'near miss', 'near misses')} (≥ ${nearMin()} of ${settings.subsetGateThreshold}) on a ` +
                `${settings.subsetGateNearMissScale}× larger one`
              : ''),
          'info',
          'Matching',
        )
        const rescueSettings = { ...settings, _gateScale: rescueScale, _gateAgain: 'low' }
        const nearScale = settings.subsetGateNearMissScale ?? 2
        const nearSettings = {
          ...settings,
          _gateScale: nearScale,
          _gateAgain: 'near',
          _gateThreshold: settings.subsetGateThreshold * nearScale,
        }
        const rescueCache = createDescriptorCache({
          pairs: rescue,
          budgetBytes: settings.descCacheMiB * 2 ** 20,
        })
        gpuRun?.setPairOrder(rescue)
        let rc = 0,
          rescued = 0
        const span = laterPassSpan(barAt, bridgeRounds === 0, 0.8)
        const rescueProgress = () => progress(rescued, rescue.length, span, msg('progress.label.gateRescue'), 'rescue')
        rescueProgress()
        const drainRescue = async () => {
          while (true) {
            if (cancelled || shouldCancel?.()) {
              cancelled = true
              return
            }
            const i = rc++
            if (i >= rescue.length) return
            const [a, b] = rescue[i]
            await matchPair(a, b, near.has(rescueIds[i]) ? nearSettings : rescueSettings, tally, rescueCache, gpuRun)
            rescueCache.release(a.uuid)
            rescueCache.release(b.uuid)
            done++
            rescued++
            rescueProgress()
          }
        }
        await Promise.all(Array.from({ length: concurrency }, drainRescue))
        log(
          `Gate rescue recovered ${stats.matched - before.matched} accepted` +
            `${stats.weak - before.weak ? ` + ${stats.weak - before.weak} weak` : ''} ${nounFor(stats.matched - before.matched + stats.weak - before.weak, 'pair')} of ${rescue.length} re-tested`,
          'info',
          'Matching',
        )
      }
      // Bridge repair (core/features/bridgeRepair.js): a match graph left in pieces gets
      // its most promising pairs between each piece and the main block matched again,
      // without the subset gate and with looser gates. F-RANSAC still verifies them.
      // Rounds repeat while the main block grows; no pair is tried twice.
      const tried = new Set()
      for (let round = 1; round <= bridgeRounds; round++) {
        if (cancelled || shouldCancel?.()) break
        const span = laterPassSpan(barAt, round === bridgeRounds && !gapPossible && !turnPossible)
        const label = msg('progress.label.bridgeRepair', { round })
        const repaired = await repairSplits(ready, pairs, settings, {
          round,
          tried,
          tally,
          untally,
          disown,
          gpuRun,
          concurrency,
          canMatch,
          planned: journal?.bridge?.[round - 1],
          onPlan: async (plan) => {
            if (journal?.phase !== 'post') return
            journal.bridge = [...(journal.bridge ?? []), plan]
            await saveJournal({ ...journal, updatedAt: new Date().toISOString() }).catch(journalFailed)
          },
          isCancelled: () => cancelled || !!shouldCancel?.(),
          onPair: (k, n) => {
            if (k) done++
            progress(k, n, span, label, `bridge-${round}`)
          },
        })
        if (repaired.cancelled) cancelled = true
        // A round the stopped run had begun is ended, whatever its first pairs joined.
        if (!repaired.grew && !journal?.bridge?.[round]) break
      }
    } finally {
      endBatch()
      dropPlaces(places)
      // Flush matchPair's throttled reactivity so everything reading the store's
      // computeds after the run sees the final state.
      touch()
      // One save for the whole run (and for a cancelled one, so what matched survives).
      await checkpointing
      following = false
      committed = await save()
      // A finished run leaves no journal; one that was cancelled keeps it, to continue later,
      // and one that could not be saved until it is. The passes below end it where they can
      // follow.
      const ended = !cancelled && !shouldCancel?.()
      if (journal && !gapPossible && !turnPossible && ended)
        await endSaved(journalAt, journal, committed ? [] : [nextSaved()])
      // Else it says what the last save holds, not what the last checkpoint did.
      else if (journal && committed) {
        if (journal.phase === 'pairs') journal.done = finished
        journal.sides = journalSides()
        await saveJournal({ ...journal, updatedAt: new Date().toISOString() }).catch(journalFailed)
      }
      const dc = descCache.stats()
      const kpAfter = kpStats()
      log(
        `Descriptors loaded ${en(dc.loads)}× (${en(dc.byteLoads)} as bytes) for ${pluralize(ready.length, 'image')} ` +
          `(${en(dc.hits)} hits, ${(dc.loadedBytes / 2 ** 30).toFixed(2)} GB read: storage ${(dc.readMs / 1000).toFixed(1)} s, ` +
          `summed), resident peak ${(dc.peakBytes / 2 ** 20).toFixed(0)} MiB; ` +
          `keypoints ${en(kpAfter.misses - kpBefore.misses)} loads, ${en(kpAfter.hits - kpBefore.hits)} hits`,
        'debug',
        'Matching',
      )
      // Always release the GPU-side descriptor cache, unless Cancel already
      // terminated the pool (and with it the cache).
      if (gpuRun) backendRecord = await gpuRun.finish({ cancelled: cancelled || !!shouldCancel?.() })
      processors.close()
    }
    const timings = {
      wallMs: performance.now() - runStarted,
      descriptorLoadMs: 0,
      descriptorBytes: 0,
      postMessageMs: 0,
      matchingMs: 0,
      verificationMs: 0,
      roundTripMs: 0,
    }
    for (const pair of pairs) {
      const t = outcomeOf(pair)?.timing
      if (t) for (const key of Object.keys(t)) timings[key] += t[key]
    }
    log(
      `Matching timing: wall ${(timings.wallMs / 1000).toFixed(2)}s; summed pair stages: ` +
        `descriptor loads ${(timings.descriptorLoadMs / 1000).toFixed(2)}s, ` +
        `postMessage serialization ${(timings.postMessageMs / 1000).toFixed(2)}s, ` +
        `matching ${(timings.matchingMs / 1000).toFixed(2)}s, verification ${(timings.verificationMs / 1000).toFixed(2)}s; ` +
        `queue/transport remainder ${(Math.max(0, timings.roundTripMs - timings.matchingMs - timings.verificationMs - timings.postMessageMs) / 1000).toFixed(2)}s. ` +
        `Concurrent stage sums can exceed wall time.`,
      'info',
      'Matching',
    )
    const countPairs = (test) => pairs.reduce((n, [a, b]) => n + (test(pairId(a.uuid, b.uuid)) ? 1 : 0), 0)
    if (cancelled || shouldCancel?.()) {
      const kept = countPairs((pid) => !settled.has(pid) && matchStore.value.get(pid)?.status === 'done')
      log(
        `Matching cancelled — ${countPairs((pid) => settled.has(pid))}/${pairs.length} done` +
          (kept
            ? `, ${pluralize(kept, 'pair')} not matched again ${kept === 1 ? 'keeps its' : 'keep their'} earlier matches`
            : ''),
        'info',
        'Matching',
      )
      return
    }
    const outcome = { failed: countPairs((pid) => failed.has(pid)) }
    outcome.matched = pairs.length - outcome.failed
    const closing = matchRunClosing(pairs.length, stats, {
      failed: outcome.failed,
      worse: worse.size,
      keptEarlier: countPairs((pid) => failed.has(pid) && matchStore.value.get(pid)?.status === 'done'),
      seconds: (performance.now() - tRun) / 1000,
      filterStationary: !!settings.filterStationary,
    })
    log(closing.message, closing.level, 'Matching')
    // Every pair failed: there is no result to describe, and a workflow's next step must
    // not go on as if there were (matchRun is the output it looks for).
    // The passes below, which would have ended the journal, have nothing to go on either.
    if (closing.level === 'error') {
      if (journal && (gapPossible || turnPossible)) await endSaved(journalAt, journal, committed ? [] : [nextSaved()])
      return outcome
    }
    if (stats.siblingMerged || stats.siblingAmbiguous) {
      log(
        `SIFT orientation siblings: ${pluralize(stats.siblingMerged, 'duplicate putative')} merged onto their dominant ` +
          `keypoint, ${pluralize(stats.siblingAmbiguous, 'ambiguous putative')} dropped (one feature matched to two)`,
        'info',
        'Matching',
      )
    }

    const previous = matchRun.value
    matchRun.value = {
      timings,
      date: new Date().toISOString(),
      strategy,
      matcher: lightglue ? 'lightglue' : flexglue ? 'flexglue' : 'bruteforce',
      // Brute-force backend actually used: 'wasm' | 'gpu' | 'gpu→wasm' (+ the GPU
      // validation verdicts, fallback count and cache counters), and the pairs of each processor.
      backend: processors.record(backendRecord),
      nImages: ready.length,
      nPairs: pairs.length,
      ...outcomeCounts(stats),
      // Orientation-sibling canonicalization (core/features/orientationSiblings.js).
      siblingMerged: stats.siblingMerged,
      siblingAmbiguous: stats.siblingAmbiguous,
      subsetGateActive: gateApplies && !skipSubsetGate,
      resolvedRansacPx,
      // The user-facing knobs only — the tuning.js internals are not what a baseline
      // varies, and dumping the merged object would bury the five that matter.
      settings: {
        ratioThreshold: settings.ratioThreshold,
        crossCheck: settings.crossCheck,
        minMatches: settings.minMatches,
        minInlierRatio: settings.minInlierRatio,
        ransacThreshPx: settings.ransacThreshPx,
        maxIters: settings.maxIters,
        verifier: settings.verifier,
        subsetGate: settings.subsetGate,
        preselectMethod: strategy === 'preselect' ? settings.preselectMethod : null,
        maxNeighbors: strategy === 'preselect' ? settings.maxNeighbors : null,
        sequentialOverlap: strategy === 'sequential' ? settings.sequentialOverlap : null,
        sequentialLoopClosure: strategy === 'sequential' ? settings.sequentialLoopClosure : null,
        sequentialRevisits: strategy === 'sequential' ? !!settings.sequentialRevisits : null,
        retrievalNeighbors: strategy === 'retrieval' ? settings.retrievalNeighbors : null,
        lgTiled: settings.matcher === 'lightglue' ? settings.lgTiled : null,
        fgDepth: flexglue ? settings.fgDepth : null,
      },
    }
    if (gapPossible || turnPossible) {
      const passed = await repairPhotos({
        ...passes,
        ready,
        journal,
        previous,
        uncounted: [...matchStore.value.keys()].filter((pid) => !settled.has(pid)),
        lost: committed ? [] : [nextSaved()],
        gapPossible,
        turnPossible,
        barAt,
      })
      return { ...outcome, ...passed }
    }
    return outcome
  }

  // The passes after a run's own pairs that detect photos again: at full size, then turned.
  // They go on in the run's journal, which ends with them. `journal.again`: the pass under
  // way, what it chose (from pairs that it then deletes) and how far it is; a stopped run
  // continues from it. `lost`: what is not on disk (promises of the moment it is): the journal
  // stays as it is until then. `lostGpu`: the GPU memory that lost devices left the run and
  // those inside it (gpuMatchRun.js `lostGpu`). `previous`: the record of the run before this one, which stays
  // when a pass matches nothing or is cancelled: the run is not finished then, and a workflow must
  // not go on. `uncounted`: the pairs of the store without an outcome of this run, which failed (and
  // can have earlier matches) or were not in its list; undefined in the journal of an earlier build.
  // → { unfinished: true } when a pass matched nothing.
  async function repairPhotos({
    images,
    ready,
    settings,
    requested,
    journal,
    saveJournal,
    journalAt,
    journalFailed,
    passesKey,
    lost = [],
    previous,
    uncounted,
    lostGpu,
    gapPossible,
    turnPossible,
    barAt,
    onProgress,
    shouldCancel,
  }) {
    lostGpu.vramLimit ??= journal?.vramLimit ?? null
    const stopped = journal?.again ?? null
    let changed = stopped?.changed ?? []
    const book = {
      lostGpu,
      stopped: (pass) => (stopped?.pass === pass ? stopped : null),
      begin(pass, photos, plan) {
        changed = [...new Set([...changed, ...photos.map((im) => im.uuid)])]
        return { pass, ...plan, changed, key: passesKey(changed), at: 0, part: null }
      },
      async save(again) {
        if (!journal || lost.length) return
        const { vramLimit } = lostGpu
        Object.assign(journal, { phase: 'again', done: [], again, record: toRaw(matchRun.value), uncounted })
        if (vramLimit) journal.vramLimit = vramLimit
        await saveJournal({ ...journal, updatedAt: new Date().toISOString() }).catch(journalFailed)
      },
      lose(until) {
        lost.push(until)
      },
      // The counts of the run's record, once pairs were matched again: of every pair of a photo
      // detected again, as all of those are new, and of the others without the `uncounted`. (A
      // failed pair is not in a project that was opened again: the number of pairs does not go
      // down.)
      recount() {
        if (!uncounted) return
        const again = new Set(changed)
        const without = new Set(uncounted)
        let n = 0
        const stats = noOutcomes()
        for (const [pid, entry] of matchStore.value) {
          if (without.has(pid) && !again.has(entry.idA) && !again.has(entry.idB)) continue
          n++
          if (entry.status === 'done') countOutcome(stats, completeOutcome(entry, settings), 1)
        }
        const record = matchRun.value
        matchRun.value = { ...record, ...outcomeCounts(stats), nPairs: Math.max(n, record?.nPairs ?? 0) }
      },
    }
    const unfinished = () => {
      matchRun.value = previous
      log(
        'The pairs of the photos detected again could not be matched: the run is not finished, and can be continued',
        'error',
        'Matching',
      )
      return { unfinished: true }
    }
    // What is left of the bar: halves when both later passes can run.
    const gapSpan = [barAt, turnPossible ? barAt + (1 - barAt) / 2 : 1]
    const options = { onProgress, shouldCancel, book }
    if (stopped ? stopped.pass === 'gap' : gapPossible) {
      const gap = await redetectGaps(images, ready, settings, requested, { ...options, span: gapSpan })
      if (gap?.nothing) return unfinished()
      if (gap) matchRun.value = { ...matchRun.value, gapRedetect: gap }
    }
    if (turnPossible && !shouldCancel?.()) {
      const turned = await turnPieces(images, ready, settings, requested, {
        ...options,
        span: [gapPossible ? gapSpan[1] : barAt, 1],
      })
      if (turned?.nothing) return unfinished()
      if (turned) matchRun.value = { ...matchRun.value, turnSearch: turned }
    }
    if (shouldCancel?.()) {
      matchRun.value = previous
      return
    }
    if (!journal) return
    if (!(await save())) lost.push(nextSaved())
    await endSaved(journalAt, journal, lost)
  }

  // The end of a run whose results may not all be on disk: a journal left behind after a Retry
  // would do the run again, over what came after it. Not waited for, when it is for a Retry.
  async function endSaved(journalAt, journal, lost) {
    const ended = Promise.all(lost).then(() => journalAt.end(journal).catch(() => {}))
    if (!lost.length) await ended
  }

  return { positionsByUuid, footprintRingsByUuid, matchAll }
}
