import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, it, expect } from 'vitest'
import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { RECONSTRUCT_DEFAULTS } from '../defaults.user.js'
import { SFM_TUNING } from '../tuning.js'
import {
  registrationOutliers,
  deregisterCamera,
  fundamentalFromPoses,
  recheckVerdicts,
  placeDoubtedAgain,
  placeConfirmed,
} from './registrationCheck.js'
import { modelCheckpoint } from './checkpoint.js'
import { recheckRegistrations } from './singleModel.js'
import { createTrackStore } from './trackStore.js'

// A ring of cameras looking at a cloud of points; every pair matches every shared point.
// Their centres are on one line, but for `raised`.
function scene(perturb = null, { raised = null } = {}) {
  const K = { fx: 800, fy: 800, cx: 500, cy: 400 }
  const pts = []
  let seed = 7
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  for (let i = 0; i < 300; i++) pts.push([rnd() * 4 - 2, rnd() * 3 - 1.5, 8 + rnd() * 3])
  const cams = new Map()
  for (let c = 0; c < 6; c++) {
    const a = (c - 2.5) * 0.08,
      R = [
        [Math.cos(a), 0, Math.sin(a)],
        [0, 1, 0],
        [-Math.sin(a), 0, Math.cos(a)],
      ]
    const C = [c * 0.6 - 1.5, `c${c}` === raised ? 0.9 : 0, 0]
    cams.set(`c${c}`, { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K })
  }
  const kp = new Map()
  for (const [u, cam] of cams) {
    const xy = new Float64Array(2 * pts.length)
    pts.forEach((X, i) => {
      const p = cam.R.map((r, k) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + cam.t[k])
      xy[2 * i] = (K.fx * p[0]) / p[2] + K.cx
      xy[2 * i + 1] = (K.fy * p[1]) / p[2] + K.cy
    })
    kp.set(u, { n: pts.length, xy })
  }
  if (perturb) {
    const c = cams.get(perturb)
    cams.set(perturb, { ...c, t: [c.t[0] + 0.8, c.t[1] - 0.4, c.t[2]] })
  }
  const ids = [...cams.keys()]
  const pairs = []
  for (let i = 0; i < ids.length; i++)
    for (let j = i + 1; j < ids.length; j++) {
      pairs.push({
        idA: ids[i],
        idB: ids[j],
        inlierCount: 300,
        matches: Uint32Array.from(pts.flatMap((_, k) => [k, k])),
      })
    }
  const index = new Map(ids.map((u, i) => [u, i]))
  return { pts, cams, kp, pairs, ids: { img: (u) => index.get(u) }, keypointsAt: (i) => kp.get(ids[i]), order: ids }
}

const base = (s) => ({ cameras: s.cams, pairs: s.pairs, keypointsAt: s.keypointsAt, ids: s.ids })

describe('registrationCheck', () => {
  it('implied F is satisfied by the true matches', () => {
    const s = scene()
    const F = fundamentalFromPoses(s.cams.get('c0'), s.cams.get('c3'))
    const a = s.kp.get('c0').xy,
      b = s.kp.get('c3').xy
    const l = [0, 1, 2].map((r) => F[r][0] * a[0] + F[r][1] * a[1] + F[r][2])
    expect(Math.abs(b[0] * l[0] + b[1] * l[1] + l[2]) / Math.hypot(l[0], l[1])).toBeLessThan(1e-6)
  })

  it('flags exactly the misplaced camera', () => {
    const s = scene('c4')
    const r = registrationOutliers({ cameras: s.cams, pairs: s.pairs, keypointsAt: s.keypointsAt, ids: s.ids })
    expect(r.flagged.map((f) => f.uuid)).toEqual(['c4'])
    expect(r.median).toBeLessThan(1e-3)
  })

  it('flags nothing in a consistent model', () => {
    const s = scene()
    expect(
      registrationOutliers({ cameras: s.cams, pairs: s.pairs, keypointsAt: s.keypointsAt, ids: s.ids }).flagged,
    ).toEqual([])
  })

  // The pair check's inputs; every camera's keypoint k observes model point k, but those of
  // `apart`, whose keypoints sit on other points: all its pairs split, its poses exact.
  const agreement = (apart = null) => ({
    pointsOf: (u) => (u === apart ? (kp) => kp + 1000 : (kp) => kp),
    epiTolPx: 4,
    agreeFrac: 0.5,
    minSplit: 5,
    minMatches: 15,
  })

  it('flags a camera most of whose strongest pairs the model overrules, though its epipolar error is small', () => {
    const s = scene()
    const r = registrationOutliers({ ...base(s), agreement: agreement('c2') })
    expect(r.flagged).toEqual([{ uuid: 'c2', px: expect.any(Number), reason: 'overruled', overruled: 5, scored: 5 }])
    expect(r.flagged[0].px).toBeLessThan(r.limit)
  })

  it('does not flag a camera with one overruled pair among its strongest', () => {
    const s = scene()
    // Each partner of c2 has one overruled pair (with c2) among its five.
    const r = registrationOutliers({ ...base(s), agreement: agreement('c2') })
    expect(r.flagged.map((f) => f.uuid)).not.toContain('c0')
    expect(r.flagged.map((f) => f.uuid)).toEqual(['c2'])
  })

  it('lists an epipolar outlier once, as epipolar', () => {
    const s = scene('c4')
    const r = registrationOutliers({ ...base(s), agreement: agreement('c4') })
    expect(r.flagged.map((f) => [f.uuid, f.reason])).toEqual([['c4', 'epipolar']])
  })

  // c2 with the keypoints past the first `share` far off their epipolar lines: every pair of
  // c2 keeps its median error and, above a half, its agreement.
  const partly = (share) => {
    const s = scene()
    const { xy } = s.kp.get('c2')
    for (let k = Math.round(share * 300); k < 300; k++) xy[2 * k + 1] += 40
    return s
  }

  it('names as weak a camera whose matches partly fit every pair, and not the partners it has them with', () => {
    for (const [share, weak] of [
      [0.6, ['c2']],
      [0.9, []],
    ]) {
      const r = registrationOutliers({ ...base(partly(share)), agreement: agreement() })
      expect(r.flagged).toEqual([])
      expect(r.weak.map((w) => w.uuid)).toEqual(weak)
      if (weak.length) expect(r.weak[0].support).toBeCloseTo(share, 2)
    }
  })

  it('names a camera most of whose matches are with a weak one', () => {
    const s = partly(0.6)
    const pairs = s.pairs.filter((e) => ![e.idA, e.idB].includes('c3') || [e.idA, e.idB].includes('c2'))
    const r = registrationOutliers({ ...base(s), pairs, agreement: agreement() })
    expect(r.weak).toEqual([
      { uuid: 'c2', support: expect.closeTo(0.6, 2) },
      { uuid: 'c3', support: null, unjudged: true },
    ])
  })

  // c2 resected by `solve` in scene `s`, every keypoint on a point that c0 and c1 hold.
  const resect = async (s, solve, { always = false, ...more } = {}) => {
    const tracks = createTrackStore(s.order.map(() => 300))
    s.pts.forEach(([x, y, z], k) => {
      const p = tracks.addPoint(x, y, z)
      for (const img of [0, 1]) tracks.addView(p, img, k)
    })
    const [row] = await placeDoubtedAgain({
      ...base(s),
      ids: { ...s.ids, uuid: (i) => s.order[i] },
      tracks,
      suspects: [{ uuid: 'c2', always }],
      except: new Set(['c2']),
      agreement: agreement(),
      minMatches: 20,
      solve,
      ...more,
    })
    return row
  }

  const shifted = (cam, dy) => ({ ...cam, t: [cam.t[0], cam.t[1] + dy, cam.t[2]] })

  it('gives a camera in doubt a resected pose only when its matches fit with it', async () => {
    const truth = scene().cams.get('c2')
    const wrong = shifted(truth, 0.8)
    const near = shifted(truth, 0.001)
    // The centres of the ring lie on one line: a move on it leaves every epipolar line.
    const [along, back] = [0.3, -0.3].map((d) => ({ ...truth, t: truth.t.map((v, k) => v + d * truth.R[k][0]) }))
    for (const [what, s, was, pose, verdict, more] of [
      ['the right place', scene(), wrong, truth, 'moved'],
      ['another wrong place', scene(), wrong, shifted(truth, -0.8), 'unclear'],
      ['no pose', scene(), wrong, null, 'unclear'],
      ['the place it has', partly(0.6), truth, near, 'confirmed'],
      ['a place no better than the one that fits', partly(0.9), truth, near, 'fits'],
      ['the same, when flagged', partly(0.9), truth, near, 'confirmed', { always: true }],
      ['a shift along the epipolar lines, when flagged', scene(), along, truth, 'moved', { always: true }],
      ['a shift the other way, when flagged', scene(), along, back, 'unclear', { always: true }],
      ['no such shift to repair, when flagged', scene(), truth, along, 'unclear', { always: true }],
      ['no pair to judge it by', scene(), wrong, truth, 'unclear', { agreement: { ...agreement(), minMatches: 301 } }],
      ['too few points', scene(), wrong, truth, 'unclear', { minMatches: 301 }],
    ]) {
      s.cams.set('c2', was)
      const row = await resect(s, async () => pose, more)
      expect(row.verdict, what).toBe(verdict)
      expect(s.cams.get('c2').t, what).toEqual(verdict === 'moved' ? truth.t : was.t)
    }
  })

  it('resects from the points that two cameras not in doubt hold, one keypoint to one point', async () => {
    const s = scene()
    const tracks = createTrackStore(s.order.map(() => 300))
    // The views of each point, as [image, keypoint]; c4 is in doubt too.
    for (const views of [
      [[0, 0], [1, 0]], // the good one
      [[0, 1], [2, 1]], // one other camera and itself
      [[0, 2], [4, 2]], // one other camera and one in doubt
      [[0, 30], [1, 30], [4, 3]], // reached by the camera in doubt alone
      [[0, 4], [3, 4]], // one keypoint …
      [[1, 5], [3, 5]], // … on two points
      [[0, 6], [1, 7]], // two keypoints on one point
    ]) {
      const p = tracks.addPoint(tracks.liveCount(), 0, 0)
      for (const [img, kp] of views) tracks.addView(p, img, kp)
    } // prettier-ignore
    const pair = (other, matches) => ({
      idA: 'c2',
      idB: other,
      inlierCount: matches.length,
      matches: Uint32Array.from(matches.flat()),
    })
    let given = null
    await resect(
      s,
      async (pts3, pts2) => {
        given = { pts3, pts2 }
        return null
      },
      {
        tracks,
        pairs: [
          pair('c0', [[0, 0], [1, 1], [2, 2], [4, 4], [6, 6]]),
          pair('c1', [[4, 5], [7, 7]]),
          pair('c4', [[3, 3]]),
        ],
        except: new Set(['c4']),
        minMatches: 1,
      },
    ) // prettier-ignore
    const { xy } = s.kp.get('c2')
    expect(given).toEqual({ pts3: [{ x: 0, y: 0, z: 0 }], pts2: [{ x: xy[0], y: xy[1] }] })
  })

  it('without the pair check, flags only by the epipolar error', () => {
    const s = scene()
    expect(registrationOutliers(base(s)).flagged).toEqual([])
  })

  it('after re-placing: keeps an overruled camera wherever it lands, leaves out one still off or not placed', () => {
    const first = [
      { uuid: 'a', reason: 'overruled' },
      { uuid: 'b', reason: 'epipolar' },
      { uuid: 'c', reason: 'epipolar' },
      { uuid: 'd', reason: 'overruled' },
      { uuid: 'e', reason: 'overruled' },
    ]
    const second = [
      { uuid: 'a', reason: 'overruled' }, // still overruled: stays
      { uuid: 'b', reason: 'epipolar' }, // still off: out
      { uuid: 'd', reason: 'epipolar' }, // now off: out
    ]
    const v = recheckVerdicts(first, second, (u) => u !== 'e')
    expect(v.readmitted).toEqual(['a', 'c'])
    expect(v.dropped).toEqual(['b', 'd', 'e'])
  })

  it('deregistering drops the camera, its views and points left under two views', () => {
    const tracks = createTrackStore([300, 300, 300])
    const p2 = tracks.addPoint(0, 0, 0)
    tracks.addView(p2, 0, 1)
    tracks.addView(p2, 2, 1)
    const p3 = tracks.addPoint(0, 0, 0)
    tracks.addView(p3, 0, 2)
    tracks.addView(p3, 1, 2)
    tracks.addView(p3, 2, 2)
    const cameras = new Map([
        ['c0', {}],
        ['c1', {}],
        ['c2', {}],
      ]),
      reg = new Set(['c0', 'c1', 'c2'])
    const gone = deregisterCamera({
      uuid: 'c2',
      cameras,
      registeredUuids: reg,
      tracks,
      ids: { img: (u) => Number(u[1]) },
    })
    expect(gone).toBe(1)
    expect(tracks.isLive(p2)).toBe(false)
    expect(tracks.viewCount(p3)).toBe(2)
    expect(cameras.has('c2')).toBe(false)
    expect(reg.has('c2')).toBe(false)
  })
})

// A camera moved `dx` along the line of the others: towards one of them nothing changes in
// the pair with it, at any distance.
const slide = (s, uuid, dx) => {
  const c = s.cams.get(uuid)
  s.cams.set(uuid, { ...c, t: c.t.map((v, k) => v - c.R[k][0] * dx) })
}

describe('placeConfirmed', () => {
  it.each([
    ['points that two other cameras hold', true, { partners: ['c4'], points: true }],
    ['one partner and no such point', false, { partners: ['c4'] }],
    ['two partners along one line', false, { partners: ['c3', 'c4'] }],
    ['two partners whose lines cross', true, { partners: ['c3', 'c4'], raised: 'c3' }],
    ['two partners, one of them placed with it', false, { partners: ['c3', 'c4'], raised: 'c3', except: ['c3'] }],
  ])('%s: %s', (_, confirmed, { partners, raised, points = false, except = [] }) => {
    const s = scene(null, { raised })
    const tracks = createTrackStore(s.order.map(() => 300))
    if (points)
      s.pts.forEach(([x, y, z], k) => {
        const p = tracks.addPoint(x, y, z)
        s.order.slice(0, 5).forEach((_, img) => tracks.addView(p, img, k))
      })
    const pairs = s.pairs.filter((e) => e.idB === 'c5' && partners.includes(e.idA))
    const agreement = {
      pointsOf: (u) => (kp) => tracks.pointAt(s.ids.img(u), kp),
      epiTolPx: 4,
      agreeFrac: 0.5,
      minSplit: 20,
      minMatches: 20,
    }
    const read = () =>
      placeConfirmed({
        uuid: 'c5',
        except: new Set(['c5', ...except]),
        cameras: s.cams,
        pairs,
        tracks,
        ids: { ...s.ids, uuid: (i) => s.order[i] },
        keypointsAt: s.keypointsAt,
        agreement,
        minMatches: 20,
      })
    expect(read()).toBe(confirmed)
    // Far from its place towards c4, the pair with c4 reads as before: only what fixes the
    // distance tells.
    if (partners.length === 1) {
      slide(s, 'c5', -0.3)
      expect(registrationOutliers({ ...base(s), pairs }).flagged).toEqual([])
      expect(read()).toBe(false)
    }
  })
})

// The whole check on the ring, with the real resection and a bundle adjustment that only
// does what a test has it do.
describe('recheckRegistrations', () => {
  beforeAll(async () => {
    const wasmUrl = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
    await initRecon({ module_or_path: await readFile(fileURLToPath(wasmUrl)) })
  })

  // Out of its place: so little that 6 of 10 matches still fit (weak), or far (flagged).
  const WEAK = 0.065,
    FAR = 0.8
  const move = (s, uuid, dy) => {
    const c = s.cams.get(uuid)
    s.cams.set(uuid, { ...c, t: [c.t[0], c.t[1] + dy, c.t[2]] })
  }

  // `off`: { camera: shift } before the check. `views(img, k)`: whether the image sees
  // point k. `onSolve(n, s, tracks)`: the n-th solve.
  const recheck = async ({
    off = {},
    onSolve = () => {},
    views = () => true,
    prepare = () => {},
    comesBack = () => true,
    ...more
  } = {}) => {
    const s = scene()
    const truth = new Map([...s.cams].map(([u, c]) => [u, c.t]))
    const tracks = createTrackStore(s.order.map(() => 300))
    s.pts.forEach(([x, y, z], k) => {
      const p = tracks.addPoint(x, y, z)
      s.order.forEach((_, img) => views(img, k) && tracks.addView(p, img, k))
    })
    prepare(tracks, s)
    for (const [u, dy] of Object.entries(off)) move(s, u, dy)
    const solves = [],
      warned = []
    const registeredUuids = new Set(s.order)
    const record = await recheckRegistrations({
      cfg: { ...RECONSTRUCT_DEFAULTS, ...SFM_TUNING },
      cameras: s.cams,
      tracks,
      ids: { ...s.ids, uuid: (i) => s.order[i] },
      keypointsAt: s.keypointsAt,
      donePairs: s.pairs,
      registeredUuids,
      checkpoint: () => modelCheckpoint({ tracks, images: [], collections: [s.cams, registeredUuids] }),
      refreshTracks: () => tracks.compact(),
      imageByUuid: (u) => ({ name: u }),
      log: (m, level) => level === 'warn' && m.startsWith('  ') && warned.push(m.trim().split(':')[0]),
      runBundleAdjust: async (label) => {
        solves.push(label)
        await onSolve(solves.length, s, tracks)
      },
      photosOut: () => s.cams.size < s.order.length,
      // A camera taken out comes back in its place.
      reregister: async (how = {}) => {
        if (!comesBack(s, how)) return
        for (const [u, t] of truth)
          if (!s.cams.has(u) && !how.skip?.has(u)) s.cams.set(u, { ...scene().cams.get(u), t })
      },
      ...more,
    })
    const inPlace = [...s.cams].filter(([u, c]) => Math.hypot(...c.t.map((v, k) => v - truth.get(u)[k])) < 0.01)
    const verdicts = Object.fromEntries((record.doubted ?? []).map((w) => [w.name, w.verdict]))
    return {
      s,
      tracks,
      record,
      verdicts,
      solves,
      warned,
      astray: s.order.filter((u) => !inPlace.some(([v]) => v === u)),
    }
  }

  it('leaves a consistent model as it is', async () => {
    const r = await recheck()
    expect(r.record).toMatchObject({ flagged: [], readmitted: [], dropped: [] })
    expect(r.record.doubted).toBeUndefined()
    expect(r.solves).toEqual([])
  })

  it('places weak cameras again together: none votes on another', async () => {
    const r = await recheck({ off: { c1: WEAK, c2: -WEAK, c3: WEAK } })
    expect(r.record.flagged).toEqual([])
    expect(r.verdicts).toEqual({ c1: 'moved', c2: 'moved', c3: 'moved' })
    expect(r.astray).toEqual([])
    expect(r.warned).toEqual([])
  })

  it('places again the cameras that only the check after a re-registration flags, with a weak one', async () => {
    const r = await recheck({
      off: { c5: FAR },
      onSolve: (n, s) => {
        if (n > 1) return
        move(s, 'c3', FAR)
        move(s, 'c4', -FAR)
        move(s, 'c1', WEAK)
      },
    })
    expect(r.record.readmitted).toEqual(['c5'])
    expect(r.verdicts).toEqual({ c3: 'moved', c4: 'moved', c1: 'moved' })
    expect(r.astray).toEqual([])
  })

  it('checks once more after a move: a camera then in doubt is placed too, one moved before is named', async () => {
    const next = await recheck({ off: { c1: WEAK }, onSolve: (n, s) => n === 1 && move(s, 'c4', WEAK) })
    expect(next.verdicts).toEqual({ c1: 'moved', c4: 'moved' })
    expect(next.astray).toEqual([])
    expect(next.warned).toEqual([])

    const back = await recheck({ off: { c1: WEAK }, onSolve: (_, s) => move(s, 'c1', WEAK) })
    expect(back.verdicts).toEqual({ c1: 'moved, unclear' })
    expect(back.solves).toHaveLength(1)
    expect(back.warned).toEqual(['c1'])

    // Below the share again for its own keypoints: a second resection confirms where it is.
    const right = await recheck({
      off: { c1: WEAK },
      onSolve: (_, s) => {
        const { xy } = s.kp.get('c1')
        for (let k = 180; k < 300; k++) xy[2 * k + 1] += 40
      },
    })
    expect(right.verdicts).toEqual({ c1: 'moved' })
    expect(right.warned).toEqual([])
  })

  it('an extension: fixed cameras in doubt stay and are not judged, and do not vote on a new one', async () => {
    const r = await recheck({ off: { c0: FAR, c5: WEAK, c2: -WEAK }, protect: new Set(['c0', 'c1', 'c5']) })
    expect(r.verdicts).toEqual({ c2: 'moved' })
    expect(r.astray).toEqual(['c0', 'c5'])
  })

  it('places again an overruled camera that a shift along its epipolar lines took away', async () => {
    const r = await recheck({
      off: { c5: FAR },
      onSolve: (n, s, tracks) => {
        if (n > 1) return
        const c = s.cams.get('c2')
        s.cams.set('c2', { ...c, t: c.t.map((v, k) => v + 0.3 * c.R[k][0]) })
        // It holds points of its own, not those of the others.
        s.pts.forEach(([x, y, z], k) => {
          tracks.removeView(tracks.pointAt(2, k), 2)
          tracks.addView(tracks.addPoint(x, y, z), 2, k)
        })
      },
    })
    expect(r.verdicts).toEqual({ c2: 'moved' })
    expect(r.astray).toEqual([])
  })

  it('a camera whose every partner is in doubt does not speak for the place of one', async () => {
    // c3 is matched with c2 alone, and both are off together.
    const r = await recheck({
      off: { c5: FAR },
      donePairs: scene().pairs.filter(({ idA, idB }) => {
        const pair = `${idA}-${idB}`
        return pair === 'c2-c3' || !/c3|c2-c[45]/.test(pair)
      }),
      onSolve: (n, s) => n === 1 && (move(s, 'c2', FAR), move(s, 'c3', FAR)),
    })
    expect(r.verdicts).toEqual({ c2: 'moved', c3: 'moved' })
    expect(r.record.rounds).toBe(2)
    expect(r.astray).toEqual([])
  })

  it('names a flagged photo of a camera rig, and places none again', async () => {
    const inRig = (u) => u === 'c2' || u === 'c3'
    const r = await recheck({
      off: { c2: WEAK, c5: FAR },
      inRig,
      protect: new Set(['c3']),
      onSolve: (n, s) => n === 1 && (move(s, 'c2', FAR), move(s, 'c3', FAR)),
    })
    expect(r.verdicts).toEqual({ c2: 'rig' })
    expect(r.warned).toContain('c2')
    expect(r.astray).toEqual(['c2', 'c3'])
    expect((await recheck({ off: { c2: WEAK }, inRig })).record.doubted).toBeUndefined()
  })

  it('registers the photos left out again after a move, and leaves out one that is still off', async () => {
    // c5 finds no place until c1 is in its own.
    const comesBack = (s) => Math.abs(s.cams.get('c1').t[1]) < 0.01
    const off = { c1: WEAK, c5: FAR }
    const back = await recheck({ off, comesBack })
    expect(back.record).toMatchObject({ dropped: [], readmitted: ['c5'], returned: ['c5'], rounds: 1 })
    expect(back.astray).toEqual([])

    const still = await recheck({ off, comesBack, onSolve: (n, s) => n > 2 && s.cams.has('c5') && move(s, 'c5', FAR) })
    expect(still.record).toMatchObject({ dropped: ['c5'], readmitted: [], returned: [] })
    expect(still.s.cams.has('c5')).toBe(false)
  })

  it('tries once more, from its pairs too, for a photo without a camera, and holds it to the check', async () => {
    const without = (more) =>
      recheck({ prepare: (_, s) => s.cams.delete('c5'), comesBack: (_, how) => how.lastTry, ...more })
    const back = await without()
    expect(back.record).toMatchObject({ returned: ['c5'], readmitted: [], dropped: [] })
    expect(back.astray).toEqual([])
    expect(back.solves).toHaveLength(1)

    const off = await without({ onSolve: (_, s) => s.cams.has('c5') && move(s, 'c5', FAR) })
    expect(off.record.returned).toBeUndefined()
    expect(off.s.cams.has('c5')).toBe(false)
  })

  it('takes back a photo that the last try places at a wrong distance from its one partner', async () => {
    let tries = 0
    const at = (dx) =>
      recheck({
        // c5 is matched with c4 alone, and no other camera sees what it sees.
        donePairs: scene().pairs.filter(({ idB, idA }) => idB !== 'c5' || idA === 'c4'),
        views: (img, k) => (img === 5 ? false : img !== 4 || k < 100),
        prepare: (tracks, s) => {
          s.cams.delete('c5')
          for (let k = 100; k < 300; k++) tracks.removeView(tracks.pointAt(0, k), 4)
        },
        comesBack: (s, how) => {
          if (how.lastTry && !how.skip.has('c5')) {
            tries++
            s.cams.set('c5', scene().cams.get('c5'))
            slide(s, 'c5', dx)
          }
          return false
        },
      })
    const off = await at(-0.3)
    expect(tries).toBe(1) // refused once, not tried again
    expect(off.s.cams.has('c5')).toBe(false)
    expect(off.record.returned).toBeUndefined()
    expect(off.solves).toEqual([])
  })

  it('gives a photo that comes back with only part of its matches fitting the second look', async () => {
    // 4 of 10 matches of c5 are wrong, each partner's another way.
    const donePairs = scene().pairs.map((e, i) =>
      e.idB !== 'c5'
        ? e
        : { ...e, matches: e.matches.map((kp, m) => (m % 2 && kp < 120 ? (kp + 7 * (i + 1)) % 120 : kp)) },
    )
    const r = await recheck({ donePairs, prepare: (_, s) => s.cams.delete('c5'), comesBack: (_, how) => how.lastTry })
    expect(r.record.returned).toEqual(['c5'])
    expect(r.record.doubted).toMatchObject([{ name: 'c5', verdict: 'confirmed' }])
  })

  it('after a move, drops what does not fit the new place, adds what does, and solves', async () => {
    let atSolve = null
    const r = await recheck({
      off: { c2: WEAK },
      // c2 sees points 100 and on, and point 299 with keypoint 0 too; no camera has point 250 yet.
      views: (img, k) => k !== 250 && (img !== 2 || (k >= 100 && k < 299)),
      prepare: (tracks) => tracks.addView(tracks.pointAt(0, 299), 2, 0),
      onSolve: (n, s, tracks) =>
        (atSolve = [0, 50, 200, 250].map((k) => {
          const p = tracks.pointAt(2, k)
          return p >= 0 && p === tracks.pointAt(0, k)
        })),
    })
    expect(r.verdicts).toEqual({ c2: 'moved' })
    expect(r.solves).toHaveLength(1)
    expect(atSolve).toEqual([true, true, true, true])
  })
})
