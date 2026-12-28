// Registration plausibility: does each registered camera agree with the epipolar
// geometry of its strongest verified pairs? (pure, operates on the run's own state)
//
// Incremental registration can accept a wrong pose and keep it. On South Building
// (128 images, 2026-10-16) a chain of cameras along a corner registered one after the
// other with falling support — 332 at 189/254 PnP inliers, 333 at 61/72 and 334 at 55/62,
// 2–4.5 px — while the images they overlap most (147–153, up to 1,137 verified matches)
// only joined later through another part of the model. 333/334 triangulated their own
// points, so they were self-consistent: residual statistics, the track filter and every
// BA were satisfied, and both ended ~2 units off (out of a 9-unit scene).
//
// What does expose them is the pairwise geometry the matcher verified. For a camera and
// one of its pair partners, the two registered poses imply a fundamental matrix; the
// pair's matches must satisfy it. Scored as the median Sampson distance over a sample
// of the pair's matches, then the median over the camera's `topPairs` strongest pairs
// to registered partners: on that run the two misplaced cameras scored 19–21 px and every
// other camera ≤ 1.05 px (model median 0.42 px).
//
// A camera can also sit wrong with a small median: placed early from a few correspondences
// (South Building with sub-pixel SIFT, 11-28: P1180308 on 39/86 PnP inliers), it scored
// 3.4 px against its five strongest pairs, under the limit, while four of the five
// disagreed with the model (two at 10–12 px, two with most matches on different model
// points); re-placed against the finished model it took 3,839/3,874 inliers and sat
// right. So a camera is also taken out when more than half of its strongest pairs disagree
// with the model by the pair check's own test (pairAgreement.js), and placed again. On
// the gate's nine sets no correctly placed camera had even one such pair among its five
// strongest (12-08). A repeated façade can give a correctly placed photo strong false
// pairs, so this test only re-places: a camera it flags stays in where it lands again,
// and is left out only if the epipolar test then flags it.
//
// Both tests read a camera's strongest pairs. A camera resected from few correspondences,
// loosely fitted, can sit wrong where those read low: only part of its
// matches, spread over many pairs, disagrees (Waterbury subsets: tens of metres off, 50 to
// 69 % of the matches agreeing, against 99 % or more for nearly every camera). So the share
// of all its matches that fit the two poses is read too. A camera below `minSupport`, one
// most of whose matches are with such cameras, or one a test above still flags after the
// re-registration, is resected once more from the finished points (placeDoubtedAgain). It
// takes the new pose only when that reaches the share, and is never left out for it: a well
// placed photo can stay below (a model that is wrong around it, repeated structure, a photo
// taken while the camera turned).
//
//
// A photo registered on the finished model, after all of that, is read the other way round:
// it stays only when something that fixes its distance confirms it (placeConfirmed). The
// tests above cannot: along the ray to a single partner every distance fits that partner.
//
// Pure apart from `deregisterCamera` and `placeDoubtedAgain`, which edit the model in place.

import { asPairList } from './matchCodec.js'
import { scorePairAgreement, PAIR_AGREES, PAIR_CONFLICTS, PAIR_UNSCORED } from './pairAgreement.js'
import { hasKp, kpX, kpY } from './keypointSet.js'
import { cameraCenter, projectWithDepth } from './geometry.js'
import { PLACEMENT_TUNING } from './relativePlacement.js'
import { mul3 } from '../mat3.js'

export const REGISTRATION_CHECK_DEFAULTS = {
  topPairs: 5, // a camera's strongest pairs to registered partners that are scored
  samplesPerPair: 200, // matches sampled per pair (evenly spaced)
  factor: 10, // flagged above factor × the model's median score …
  minPx: 5, // … and above this floor (detection px, × the run's scale factor)
  overruledMinScored: 3, // of the strongest pairs, at least this many scored to judge "overruled"
  minSupport: 0.75, // weak below this share of its matches fitting the two poses
}

const tr3 = (A) => [0, 1, 2].map((i) => [0, 1, 2].map((j) => A[j][i]))
const kInv = (K) => [
  [1 / K.fx, 0, -K.cx / K.fx],
  [0, 1 / K.fy, -K.cy / K.fy],
  [0, 0, 1],
]

// The fundamental matrix two registered cameras imply (x_b·F·x_a = 0, pixel coords).
export function fundamentalFromPoses(a, b) {
  const R = mul3(b.R, tr3(a.R))
  const ta = R.map((r) => r[0] * a.t[0] + r[1] * a.t[1] + r[2] * a.t[2])
  const t = b.t.map((v, k) => v - ta[k])
  const tx = [
    [0, -t[2], t[1]],
    [t[2], 0, -t[0]],
    [-t[1], t[0], 0],
  ]
  return mul3(mul3(tr3(kInv(b.K)), mul3(tx, R)), kInv(a.K))
}

// Median Sampson distance (px) of a pair's matches under F; null without usable matches.
// `kpA`/`kpB` are KeypointSets ({ xy }); `matches` a pair's packed match list.
export function pairSampsonMedianPx(F, kpA, kpB, matches, samples = REGISTRATION_CHECK_DEFAULTS.samplesPerPair) {
  const m = asPairList(matches)
  const n = m.length
  if (!n) return null
  const step = Math.max(1, Math.floor(n / samples))
  const errs = []
  for (let i = 0; i < n; i += step) {
    const a = m.a(i),
      b = m.b(i)
    const x1 = kpA.xy[2 * a],
      y1 = kpA.xy[2 * a + 1],
      x2 = kpB.xy[2 * b],
      y2 = kpB.xy[2 * b + 1]
    // A keypoint dropped at ingest (fisheye, far off-axis) is NaN.
    // eslint-disable-next-line no-self-compare
    if (x1 !== x1 || x2 !== x2) continue
    const l0 = F[0][0] * x1 + F[0][1] * y1 + F[0][2]
    const l1 = F[1][0] * x1 + F[1][1] * y1 + F[1][2]
    const l2 = F[2][0] * x1 + F[2][1] * y1 + F[2][2]
    const r0 = F[0][0] * x2 + F[1][0] * y2 + F[2][0]
    const r1 = F[0][1] * x2 + F[1][1] * y2 + F[2][1]
    const d = Math.sqrt(l0 * l0 + l1 * l1 + r0 * r0 + r1 * r1)
    if (d > 0) errs.push(Math.abs(x2 * l0 + y2 * l1 + l2) / d)
  }
  if (!errs.length) return null
  errs.sort((p, q) => p - q)
  return errs[errs.length >> 1]
}

// Score every registered camera; flag the ones far off the model's norm, and (with
// `agreement`) the ones most of whose strongest pairs the model overrules.
//   cameras      Map uuid → { R, t, K }        pairs  [{ idA, idB, matches, inlierCount, weak? }]
//   keypointsAt  img index → KeypointSet       ids    { img(uuid) }
//   scale        the run's detection-scale factor (px gates follow detection resolution)
//   agreement    { pointsOf, epiTolPx, agreeFrac, minSplit, minMatches }: the pair check's
//                inputs (pairAgreement.js scorePairAgreement); without it only the
//                epipolar test runs
// Returns { scores: Map uuid → px, median, limit, flagged: [{ uuid, px, reason, overruled?, scored? }],
// weak: [{ uuid, support, unjudged? }] } (flagged: epipolar outliers first, worst first; then the
// overruled, most overruled first. weak, with `agreement` only: the cameras not flagged
// with under `minSupport` of their matches fitting, least first; then, `unjudged`, those most
// of whose matches are with the cameras flagged or weak).
// reason 'epipolar': its median Sampson error is over the limit; 'overruled': more than
// half of its scored strongest pairs disagree with the model, the error under the limit.
export function registrationOutliers({ cameras, pairs, keypointsAt, ids, scale = 1, cfg = {}, agreement = null }) {
  const c = { ...REGISTRATION_CHECK_DEFAULTS, ...cfg }
  const byCam = new Map()
  for (const e of pairs) {
    if (e.weak || !(e.inlierCount > 0) || !cameras.has(e.idA) || !cameras.has(e.idB)) continue
    for (const u of [e.idA, e.idB]) {
      if (!byCam.has(u)) byCam.set(u, [])
      byCam.get(u).push(e)
    }
  }
  const scores = new Map()
  const tops = new Map()
  for (const [u, es] of byCam) {
    const top = es.sort((p, q) => q.inlierCount - p.inlierCount).slice(0, c.topPairs)
    tops.set(u, top)
    const v = []
    for (const e of top) {
      const F = fundamentalFromPoses(cameras.get(e.idA), cameras.get(e.idB))
      const px = pairSampsonMedianPx(
        F,
        keypointsAt(ids.img(e.idA)),
        keypointsAt(ids.img(e.idB)),
        e.matches,
        c.samplesPerPair,
      )
      if (px != null) v.push(px)
    }
    if (!v.length) continue
    v.sort((p, q) => p - q)
    scores.set(u, v[v.length >> 1])
  }
  const all = [...scores.values()].sort((p, q) => p - q)
  const median = all.length ? all[all.length >> 1] : 0
  const limit = Math.max(c.factor * median, c.minPx * scale)
  const flagged = [...scores]
    .filter(([, px]) => px > limit)
    .map(([uuid, px]) => ({ uuid, px, reason: 'epipolar' }))
    .sort((p, q) => q.px - p.px)
  let weak = []
  if (agreement) {
    const scored = scorePairs([...byCam.values()].flat(), cameras, ids, keypointsAt, agreement)
    const over = []
    for (const [u, top] of tops) {
      if (!scores.has(u) || scores.get(u) > limit) continue
      let judged = 0,
        overruled = 0
      for (const e of top) {
        const st = scored.get(e).status
        if (st === PAIR_UNSCORED) continue
        judged++
        if (st === PAIR_CONFLICTS) overruled++
      }
      if (judged >= c.overruledMinScored && 2 * overruled > judged)
        over.push({ uuid: u, px: scores.get(u), reason: 'overruled', overruled, scored: judged })
    }
    over.sort((p, q) => q.overruled / q.scored - p.overruled / p.scored || q.px - p.px)
    flagged.push(...over)
    weak = weakCameras(byCam, scored, new Set(flagged.map((f) => f.uuid)), c.minSupport)
  }
  return { scores, median, limit, flagged, weak }
}

// Each pair (once, though both its cameras list it) scored against the model as the pair
// check scores it. → Map pair → its score (pairAgreement.js).
function scorePairs(pairs, cameras, ids, keypointsAt, { pointsOf, epiTolPx, agreeFrac, minSplit, minMatches }) {
  const unique = [...new Set(pairs)]
  const scored = scorePairAgreement({
    pairs: unique,
    cameraOf: (u) => cameras.get(u) ?? null,
    keypointsOf: (u) => keypointsAt(ids.img(u)),
    pointsOf,
    epiTolPx,
    agreeFrac,
    minSplit,
    minMatches,
  })
  return new Map(unique.map((e, i) => [e, scored[i]]))
}

// Camera `uuid`'s matches over its scored pairs with cameras outside `except`: the `share`
// that fits the two poses (null without any), and how many of all its scored ones they are
// (`judged`, 0 to 1).
function support(uuid, pairs, scored, except) {
  let all = 0,
    matches = 0,
    fit = 0
  for (const e of pairs) {
    const s = scored.get(e)
    if (s.epiAgreeFrac == null) continue
    all += s.n
    if (except.has(partner(e, uuid))) continue
    matches += s.n
    fit += s.n * s.epiAgreeFrac
  }
  return { share: matches ? fit / matches : null, judged: all ? matches / all : 1 }
}

const partner = (e, uuid) => (e.idA === uuid ? e.idB : e.idA)

// The pairs of camera `uuid` that can speak for its place: verified, with a registered
// partner.
const pairsInModel = (uuid, pairs, cameras) =>
  pairs.filter(
    (e) => !e.weak && e.inlierCount > 0 && (e.idA === uuid || e.idB === uuid) && cameras.has(partner(e, uuid)),
  )

// The cameras under `minSupport`, least supported first. Each one taken stops counting
// against the others, as do those already flagged, so a good neighbour of a misplaced
// camera is not named for the pairs it has with it. Last, those most of whose matches are with
// the cameras taken: little is left that could show them to be wrong.
function weakCameras(byCam, scored, flagged, minSupport) {
  const out = new Set(flagged),
    weak = [],
    shares = new Map()
  const read = (uuid) => {
    if (!out.has(uuid)) shares.set(uuid, support(uuid, byCam.get(uuid), scored, out).share)
  }
  for (const uuid of byCam.keys()) read(uuid)
  for (;;) {
    let worst = null
    for (const [uuid, s] of shares)
      if (s != null && s < minSupport && !(worst?.support <= s)) worst = { uuid, support: s }
    if (!worst) break
    out.add(worst.uuid)
    shares.delete(worst.uuid)
    weak.push(worst)
    for (const e of byCam.get(worst.uuid)) read(partner(e, worst.uuid))
  }
  for (const [uuid, share] of shares)
    if (support(uuid, byCam.get(uuid), scored, out).judged < 0.5) weak.push({ uuid, support: share, unjudged: true })
  return weak
}

// The points that the matches of camera `uuid` with cameras outside `except` reach, each
// with the keypoint that sees it. Only points that two or more of those cameras hold on
// their own, and one keypoint to one point, both ways: an ambiguous link feeds RANSAC
// contradictions. → { pts3, pts2 }
function pointsSeenBy(uuid, pairs, { tracks, ids, keypointsAt, except }) {
  const set = keypointsAt(ids.img(uuid))
  const pointOf = new Map(),
    kpOf = new Map(),
    bad = new Set()
  for (const e of pairs) {
    const mine = e.idA === uuid
    const other = partner(e, uuid)
    if (except.has(other)) continue
    const img = ids.img(other),
      m = asPairList(e.matches)
    for (let i = 0; i < m.length; i++) {
      const kp = mine ? m.a(i) : m.b(i)
      const p = tracks.pointAt(img, mine ? m.b(i) : m.a(i))
      if (p < 0 || !hasKp(set, kp)) continue
      if ((pointOf.get(kp) ?? p) !== p || (kpOf.get(p) ?? kp) !== kp) bad.add(p)
      pointOf.set(kp, p)
      kpOf.set(p, kp)
    }
  }
  const pts3 = [],
    pts2 = []
  for (const [kp, p] of pointOf) {
    if (bad.has(p)) continue
    let held = 0
    tracks.forEachView(p, (img) => {
      const holder = ids.uuid(img)
      if (holder !== uuid && !except.has(holder)) held++
    })
    if (held < 2) continue
    pts3.push({ x: tracks.x(p), y: tracks.y(p), z: tracks.z(p) })
    pts2.push({ x: kpX(set, kp), y: kpY(set, kp) })
  }
  return { pts3, pts2 }
}

// The median distance (px) between the images of the points under two poses.
function posesApartPx(a, b, pts3) {
  const d = pts3.map(({ x, y, z }) => {
    const p = projectWithDepth(a, x, y, z),
      q = projectWithDepth(b, x, y, z)
    return p && q ? Math.hypot(p.u - q.u, p.v - q.v) : Infinity
  })
  d.sort((p, q) => p - q)
  return d[d.length >> 1]
}

// The share of the points that a pose sees within `tolPx` of their keypoints.
function seenShare(cam, { pts3, pts2 }, tolPx) {
  const seen = pts3.filter(({ x, y, z }, i) => {
    const p = projectWithDepth(cam, x, y, z)
    return p && Math.hypot(p.u - pts2[i].x, p.v - pts2[i].y) <= tolPx
  })
  return seen.length / pts3.length
}

// Resect each of the cameras `suspects` ([{ uuid, always, stay }]) once more, from what the
// other cameras outside `except` (those in doubt) hold. It takes the new pose when at least
// `minSupport` of its matches with those fit with it, and fewer did before. Matches that fit
// before too leave a shift along the epipolar lines (repeated structure along one strip):
// there the same is asked of the points, which such a shift does move. A suspect that is not
// under the share is passed over, unless `always`; one that is to `stay` is only compared with
// where it would go. `solve(pts3d, pts2d, K)` is PnP with RANSAC ({ R, t } or null). Edits
// `cameras` only: the caller filters the moved cameras' observations and adjusts the model.
// → [{ uuid, support, resected, verdict }], the shares under the pose it had and the new one
// (null without a scored pair or a pose). verdict: 'moved'; 'fits' (passed over); 'confirmed'
// (the new pose sees the points where the old one does, within the pair check's tolerance);
// 'unclear' (it is elsewhere and no better, or there is none)
export async function placeDoubtedAgain({
  suspects,
  except,
  cameras,
  pairs,
  tracks,
  ids,
  keypointsAt,
  agreement,
  solve,
  minMatches,
  minSupport = REGISTRATION_CHECK_DEFAULTS.minSupport,
}) {
  const out = []
  for (const { uuid, always, stay } of suspects) {
    const camera = cameras.get(uuid)
    const own = pairsInModel(uuid, pairs, cameras)
    const shareWith = (cam) =>
      support(uuid, own, scorePairs(own, new Map(cameras).set(uuid, cam), ids, keypointsAt, agreement), except).share
    const row = { uuid, support: shareWith(camera), resected: null, verdict: 'unclear' }
    out.push(row)
    const fitted = row.support >= minSupport
    if (fitted && !always) {
      row.verdict = 'fits'
      continue
    }
    const points = pointsSeenBy(uuid, own, { tracks, ids, keypointsAt, except })
    const { pts3, pts2 } = points
    const pose = pts3.length >= minMatches ? await solve(pts3, pts2, camera.K) : null
    if (!pose) continue
    const placed = { ...camera, R: pose.R, t: pose.t }
    row.resected = shareWith(placed)
    const sees = (cam) => seenShare(cam, points, agreement.epiTolPx) >= minSupport
    if (!stay && row.resected >= minSupport && (!fitted || (sees(placed) && !sees(camera)))) {
      cameras.set(uuid, placed)
      row.verdict = 'moved'
    } else if (posesApartPx(camera, placed, pts3) <= agreement.epiTolPx) row.verdict = 'confirmed'
  }
  return out
}

// Whether something that fixes the distance confirms the place of camera `uuid`, the
// cameras `except` (registered with it) not counting. Either at least `minMatches` points
// that two or more other cameras hold, `minSupport` of them seen from there; or two
// partners whose pairs agree with the model and whose lines to the camera cross at
// `minRayDeg` or more (the angle that placing from pairs asks, relativePlacement.js).
export function placeConfirmed({
  uuid,
  except,
  cameras,
  pairs,
  tracks,
  ids,
  keypointsAt,
  agreement,
  minMatches,
  minSupport = REGISTRATION_CHECK_DEFAULTS.minSupport,
  minRayDeg = PLACEMENT_TUNING.minRayAngleDeg,
}) {
  const camera = cameras.get(uuid)
  const own = pairsInModel(uuid, pairs, cameras).filter((e) => !except.has(partner(e, uuid)))
  const points = pointsSeenBy(uuid, own, { tracks, ids, keypointsAt, except })
  if (points.pts3.length >= minMatches && seenShare(camera, points, agreement.epiTolPx) >= minSupport) return true
  const at = cameraCenter(camera)
  const lines = [...scorePairs(own, cameras, ids, keypointsAt, agreement)]
    .filter(([, score]) => score.status === PAIR_AGREES)
    .map(([e]) => {
      const d = cameraCenter(cameras.get(partner(e, uuid))).map((v, k) => v - at[k])
      const length = Math.hypot(...d)
      return d.map((v) => v / length)
    })
  // Lines, not directions: partners on both sides of the camera fix nothing along them.
  const parallel = Math.cos((minRayDeg * Math.PI) / 180)
  return lines.some((a, i) =>
    lines.slice(i + 1).some((b) => Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) < parallel),
  )
}

// After the flagged cameras were taken out and placed again: which stay and which are
// left out. A camera that did not register again is left out; one the epipolar test
// flags again is left out (an unregistered camera is better than a misplaced one); one
// flagged only as overruled stays where it landed, whatever the second check says of its
// pairs (a correctly placed photo can have strong false pairs; see the top of the file).
//   first   the flagged list that took them out    second  registrationOutliers after
// → { readmitted: [uuid], dropped: [uuid] }
export function recheckVerdicts(first, second, isRegistered) {
  const stillOff = new Set(second.filter((f) => f.reason === 'epipolar').map((f) => f.uuid))
  const readmitted = [],
    dropped = []
  for (const { uuid } of first) {
    if (!isRegistered(uuid) || stillOff.has(uuid)) dropped.push(uuid)
    else readmitted.push(uuid)
  }
  return { readmitted, dropped }
}

// Take a camera out of the model: its views leave every track, points left with fewer
// than two views go, and the camera is no longer registered. The caller compacts the
// store afterwards (refreshTracks). Returns the number of points removed.
export function deregisterCamera({ uuid, cameras, registeredUuids, tracks, ids }) {
  const img = ids.img(uuid)
  const touched = []
  tracks.forEachPoint((p) => {
    if (tracks.viewKp(p, img) >= 0) touched.push(p)
  })
  let removed = 0
  for (const p of touched) {
    tracks.removeView(p, img)
    if (tracks.viewCount(p) < 2) {
      tracks.removePoint(p)
      removed++
    }
  }
  cameras.delete(uuid)
  registeredUuids?.delete(uuid)
  return removed
}
