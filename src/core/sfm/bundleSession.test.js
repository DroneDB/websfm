import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { RECONSTRUCT_DEFAULTS } from '../defaults.user.js'
import { SFM_TUNING } from '../tuning.js'
import { controlNote, createBundleSession } from './bundleSession.js'
import { createSelfCalFold } from './selfCalFold.js'
import { resolveK } from './reconstruction.js'
import { createTrackStore, makeImageIds } from './trackStore.js'
import { wholeDisagreement } from './verdict.js'

// The control a solve weighed less: a DEM-held solve lists its held tie points first
// among the anchors and its GCPs after them, and the line must not call a held tie point
// a GCP (nor send the user to the GCP table for it).
describe('controlNote', () => {
  const name = (ci) => `IMG_${ci}`

  it('names held tie points as such, at info, when they alone were weighed less', () => {
    const { line, level } = controlNote(
      'DEM-held bundle adjustment',
      { delta: { gcps: Infinity, dem: 3, positions: Infinity }, anchors: [0, 4, 7], priors: [] },
      10,
      name,
    )
    expect(level).toBe('info')
    expect(line).toContain('3 tie points held to the DEM weighed less')
    expect(line).not.toContain('GCP')
    expect(line).toContain('reference DEM')
  })

  it('counts the anchors past the held tie points as GCPs, with a warning', () => {
    const { line, level } = controlNote(
      'DEM-held bundle adjustment',
      { delta: { gcps: 4.5, dem: 3, positions: Infinity }, anchors: [2, 10, 11], priors: [] },
      10,
      name,
    )
    expect(level).toBe('warn')
    expect(line).toContain('2 GCPs and 1 tie point held to the DEM weighed less')
    expect(line).toContain('their residuals are past 4.5 σ and 3.0 σ, far beyond the others of their kind')
    expect(line).toContain('Check them for a wrong value')
  })

  it('names the camera positions, and calls every anchor a GCP outside a DEM hold', () => {
    const { line, level } = controlNote(
      'GCP-anchored bundle adjustment',
      { delta: { gcps: 27, dem: Infinity, positions: 4.25 }, anchors: [0], priors: [3, 5] },
      0,
      name,
    )
    expect(level).toBe('warn')
    expect(line).toBe(
      'GCP-anchored bundle adjustment: 2 camera positions (IMG_3, IMG_5) and 1 GCP weighed less: their residuals are past 4.3 σ and 27.0 σ, far beyond the others of their kind. Check them for a wrong value (Quality Report ▸ GCP and pose tables)',
    )
  })

  it('is a record at info when the control check tests them after the solve', () => {
    const { line, level } = controlNote(
      'camera-prior bundle adjustment',
      { delta: { gcps: Infinity, dem: Infinity, positions: 5.7 }, anchors: [], priors: [9] },
      0,
      name,
      { checked: true },
    )
    expect(level).toBe('info')
    expect(line).toContain(
      "1 camera position (IMG_9) weighed less: their residual is past 5.7 σ, far beyond the others'",
    )
    expect(line).toContain('The control check after the solve tests them')
  })
})

// What a refused position solve says about the model and the positions as a whole.
beforeAll(async () => {
  const wasmUrl = new URL('../../wasm/reconstruction/reconstruction_bg.wasm', import.meta.url)
  await initRecon({ module_or_path: await readFile(fileURLToPath(wasmUrl)) })
})

describe('positions that disagree with the model as a whole', () => {
  const FEET = 3.280839895
  // Two strips flown towards each other over uneven ground, the cameras and the points
  // where they are. `offset`: metres each position is off along its own strip's direction
  // of flight (a time offset between camera and GNSS). `perMetre`: the positions' unit.
  function session({ offset, perMetre = 1 }) {
    const K = { fx: 1000, fy: 1000, cx: 500, cy: 500 }
    const R = [
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, -1],
    ]
    const centres = [0, 1].flatMap((strip) => [0, 1, 2, 3, 4].map((i) => [20 * i, 30 * strip, 100]))
    const uuids = centres.map((_, i) => `c${i}`)
    const cameras = new Map(
      centres.map((C, i) => [uuids[i], { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])), K }]),
    )
    let seed = 7
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const points = Array.from({ length: 300 }, () => [rnd() * 100 - 10, rnd() * 70 - 20, rnd() * 15])
    const pixel = (i, X) => {
      const p = R.map((r, k) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + cameras.get(uuids[i]).t[k])
      return { x: (K.fx * p[0]) / p[2] + K.cx, y: (K.fy * p[1]) / p[2] + K.cy }
    }
    const inside = ({ x, y }) => x >= 0 && x <= 1000 && y >= 0 && y <= 1000
    const sets = uuids.map((_, i) => ({
      n: points.length,
      xy: Float64Array.from(points.flatMap((X) => Object.values(pixel(i, X)))),
    }))
    const tracks = createTrackStore(uuids.map(() => points.length))
    points.forEach((X, k) => {
      const seenBy = uuids.map((_, i) => i).filter((i) => inside(pixel(i, X)))
      if (seenBy.length < 2) return
      const p = tracks.addPoint(...X)
      for (const i of seenBy) tracks.addView(p, i, k)
    })
    const bundles = createBundleSession({
      cfg: { ...RECONSTRUCT_DEFAULTS, ...SFM_TUNING, cameraPriorRefineIntrinsics: 'none', gcpRefineIntrinsics: 'none' },
      cameras,
      tracks,
      ids: makeImageIds(uuids),
      keypointsAt: (i) => sets[i],
      imageByUuid: (u) => ({ name: u }),
      sensorIntByUuid: new Map(uuids.map((u) => [u, 0])),
      intrinsicsRecord: new Map(),
      selfCalRecord: { passes: [], adjustments: [] },
      selfCal: { baLensOf: () => null, groupOf: () => 'sensor:0' },
      cameraPriors: centres.map(([x, y, z], i) => ({
        uuid: uuids[i],
        x: (x + (i < 5 ? offset : -offset)) * perMetre,
        y: y * perMetre,
        z: z * perMetre,
        accuracyX: 0.03 * perMetre,
        accuracyY: 0.03 * perMetre,
        accuracyZ: 0.05 * perMetre,
        ...(perMetre !== 1 ? { unitsPerMetre: perMetre } : {}),
      })),
      gcps: [
        [0, 0, 2],
        [60, 5, 8],
        [20, 35, 3],
        [70, 30, 12],
      ].map((X, n) => ({
        name: `G${n}`,
        x: X[0] * perMetre,
        y: X[1] * perMetre,
        z: X[2] * perMetre,
        accuracyX: 0.02 * perMetre,
        accuracyY: 0.02 * perMetre,
        accuracyZ: 0.03 * perMetre,
        observations: uuids
          .map((uuid, i) => ({ uuid, at: pixel(i, X) }))
          .filter((o) => inside(o.at))
          .map(({ uuid, at }) => ({ uuid, px: at.x, py: at.y })),
      })),
      modelReprojStats: () => ({ median: 0, mean: 0, p95: 0 }),
      log: () => {},
    })
    return { bundles, uuids }
  }

  it.each([
    ['a time offset of 15 m, positions in metres', 15, 1, true],
    ['the same in feet', 15, FEET, true],
    // 2 m is 6.6 feet: the limit is in metres, whatever the positions' unit.
    ['a time offset of 2 m, positions in feet', 2, FEET, false],
  ])('%s', async (_, offset, perMetre, whole) => {
    const { bundles } = session({ offset, perMetre })
    await bundles.runCameraPriorBundleAdjust()
    const [refused] = bundles.refusedSolves()
    expect(refused.kind).toBe('positions')
    expect(refused.misfit.median).toBeGreaterThan(0.5 * offset)
    expect(refused.misfit.median).toBeLessThan(1.5 * offset)
    expect(refused.misfit.accuracy).toBeCloseTo(0.03)
    expect(!!wholeDisagreement(bundles.refusedSolves())).toBe(whole)
  })

  it('says nothing of it once a solve held to GCPs is kept', async () => {
    const { bundles, uuids } = session({ offset: 15 })
    await bundles.runCameraPriorBundleAdjust()
    expect(wholeDisagreement(bundles.refusedSolves())).toBeDefined()
    // The control check leaves the failing positions out before the GCPs hold the block.
    bundles.excludePositions(uuids)
    await bundles.runGcpAnchoredBundleAdjust()
    expect(bundles.controlHeld()).toBe(true)
    expect(bundles.refusedSolves()).toHaveLength(1)
    expect(wholeDisagreement(bundles.refusedSolves())).toBeUndefined()
  })
})

describe('a focal the photos do not fix', () => {
  // Photos over level ground, 1000 × 750 px from a height of 100. Each of `photos`:
  //   sensorId, meta   its camera group and its tags (the starting K is read off them)
  //   sensor           its row of the Sensors table
  //   fx               the true focal, px (default: the one of its tags)
  //   tilt             radians off straight down, in turn to both sides (default 0)
  //   site             0 or 1: another part of the block, which shares a strip of the ground
  //   later            not registered yet
  const session = (photos, settings = {}) => {
    let seed = 11
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const down = (tiltX, tiltY) => {
      const [a, b] = [Math.cos(tiltX), Math.sin(tiltX)],
        [c, d] = [Math.cos(tiltY), Math.sin(tiltY)]
      return [
        [c, b * d, a * d],
        [0, -a, b],
        [d, -b * c, -a * c],
      ]
    }
    const onSite = {}
    const imgs = photos.map(({ sensorId, sensor = null, meta, fx, tilt = 0, site = 0, later }, i) => {
      const n = (onSite[site] = (onSite[site] ?? -1) + 1)
      const R = down((rnd() - 0.5) * 0.02 + (n % 2 ? tilt : -tilt), (rnd() - 0.5) * 0.02)
      const C = [170 * site + 30 * (n % 4), 30 * Math.floor(n / 4), 100]
      const pose = { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }
      const uuid = `c${i}`
      const tags = { width: 1000, height: 750, ...meta }
      const K = resolveK(tags, sensor)
      return { uuid, name: uuid, sensorId, sensor, meta: tags, K, fx: fx ?? K.fx, pose: later ? null : pose }
    })
    const sites = Object.keys(onSite).map(Number)
    const points = sites.flatMap((site) =>
      Array.from({ length: 600 }, () => [170 * site + rnd() * 190 - 50, rnd() * 160 - 50, 0]),
    )
    for (const im of imgs) {
      const xy = new Float64Array(2 * points.length).fill(NaN)
      points.forEach((X, k) => {
        if (!im.pose) return
        const p = im.pose.R.map((r, j) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + im.pose.t[j])
        const x = (im.fx * p[0]) / p[2] + im.K.cx + rnd() - 0.5,
          y = (im.fx * p[1]) / p[2] + im.K.cy + rnd() - 0.5
        if (x >= 0 && x <= 1000 && y >= 0 && y <= 750) xy.set([x, y], 2 * k)
      })
      im.kp = { n: points.length, xy }
    }
    const tracks = createTrackStore(imgs.map((im) => im.kp.n))
    points.forEach((X, k) => {
      const seenBy = imgs.flatMap((im, i) => (Number.isFinite(im.kp.xy[2 * k]) ? [i] : []))
      if (seenBy.length < 2) return
      const p = tracks.addPoint(...X)
      for (const i of seenBy) tracks.addView(p, i, k)
    })
    const cameras = new Map(imgs.filter((im) => im.pose).map((im) => [im.uuid, { ...im.pose, K: im.K }]))
    const Kmap = new Map(imgs.map((im) => [im.uuid, im.K]))
    const groups = [...new Set(imgs.map((im) => im.sensorId))]
    const sensorIntByUuid = new Map(imgs.map((im) => [im.uuid, groups.indexOf(im.sensorId)]))
    const intrinsicsRecord = new Map()
    for (const im of imgs) {
      const key = im.sensorId ?? `image:${im.uuid}`
      if (!intrinsicsRecord.has(key))
        intrinsicsRecord.set(key, { sensorId: im.sensorId, fxNominal: im.K.fx, source: im.K.source })
    }
    const selfCal = createSelfCalFold({
      imgs,
      cameras,
      Kmap,
      moveGcpObs: () => {},
      sensorIntByUuid,
      fiducialTransforms: new Map(),
      log: () => {},
    })
    const bundles = createBundleSession({
      cfg: { ...RECONSTRUCT_DEFAULTS, ...SFM_TUNING, selfCalStaged: true, ...settings },
      cameras,
      tracks,
      ids: makeImageIds(imgs.map((im) => im.uuid)),
      keypointsAt: (i) => imgs[i].kp,
      imageByUuid: (u) => imgs.find((im) => im.uuid === u),
      sensorIntByUuid,
      intrinsicsRecord,
      selfCalRecord: { passes: [], adjustments: [] },
      selfCal,
      cameraPriors: [],
      gcps: [],
      modelReprojStats: () => ({ median: 0, mean: 0, p95: 0, max: 0, count: 0 }),
      log: () => {},
    })
    const solve = () => bundles.runBundleAdjust('post-filter bundle adjustment 1', 20, 'f', { lensSigma: true })
    return { solve, imgs, cameras, Kmap, intrinsicsRecord }
  }
  // Tags of 1000 px where the sensor table of the camera model gives 1053.
  const drone = { sensorId: 's', meta: { model: 'FC300S', focalLength: 6.5, focalLength35: 34.61 } }
  const sensorWidth = (6.5 / 6.17) * 1000

  it('holds every photo of the group, also one that registers later', async () => {
    const { solve, cameras, Kmap } = session([...Array(12).fill(drone), { ...drone, later: true }])
    await solve()
    expect(cameras.get('c0').K.fx).toBeCloseTo(sensorWidth, 6)
    expect(Kmap.get('c12').fx).toBeCloseTo(sensorWidth, 6)
  })

  it('holds each photo at its own focal where the zoom differs within the group', async () => {
    const at = (mm) => ({ sensorId: 's', meta: { model: 'Other', focalLength35: mm } })
    const { solve, imgs, cameras } = session([35, 35, 70, 35, 70, 35, 35, 35, 70, 35, 35, 35].map(at))
    expect(imgs[2].K.fx).toBeCloseTo(2 * imgs[0].K.fx, 6)
    await solve()
    for (const im of imgs) expect(cameras.get(im.uuid).K.fx).toBeCloseTo(im.K.fx, 6)
  })

  it('holds one camera and solves another whose photos fix its focal, in one solve', async () => {
    const oblique = { sensorId: 'o', meta: { model: 'Other', focalLength35: 35 }, fx: 1100, tilt: 0.5, site: 1 }
    const { solve, cameras, intrinsicsRecord } = session([...Array(12).fill(drone), ...Array(12).fill(oblique)])
    await solve()
    expect(cameras.get('c0').K.fx).toBeCloseTo(sensorWidth, 6)
    expect(Math.abs(cameras.get('c12').K.fx / 1100 - 1)).toBeLessThan(0.02)
    expect(intrinsicsRecord.get('s').focalUnfixed).toMatchObject({ held: true, from: 'format' })
    expect(intrinsicsRecord.get('o').focalUnfixed).toBeUndefined()
  })

  it('records it for every photo without a sensor', async () => {
    const { solve, intrinsicsRecord } = session(Array(12).fill({ ...drone, sensorId: null }))
    await solve()
    for (const rec of intrinsicsRecord.values()) expect(rec.focalUnfixed).toMatchObject({ held: true, from: 'format' })
  })

  it('gives a photo its focal back when the solve with the held one is refused', async () => {
    // No principal point is near enough to the centre for this guard.
    const { solve, imgs, cameras, Kmap, intrinsicsRecord } = session(Array(12).fill(drone), {
      selfCalMaxPrincipalOffsetFrac: -1,
    })
    await solve()
    expect(cameras.get('c0').K.fx).toBeCloseTo(imgs[0].K.fx, 6)
    expect(Kmap.get('c0').fx).toBeCloseTo(imgs[0].K.fx, 6)
    expect(intrinsicsRecord.get('s').focalUnfixed).toMatchObject({ held: false })
  })

  it.each([
    ['the tag', 1000, null],
    ['the focal the user gave', 700, { focal: 700, focalUnit: 'px' }],
  ])('photos that fix a focal 1.43 times %s bring it to %i px', async (_, fx, sensor) => {
    const photo = { sensorId: 'o', sensor, meta: { focalLength35: 24.23 }, fx: 1000, tilt: 0.5 }
    const { solve, imgs, cameras } = session(Array(12).fill(photo))
    expect(Math.abs(imgs[0].K.fx / 700 - 1)).toBeLessThan(0.01)
    await solve()
    expect(Math.abs(cameras.get('c0').K.fx / fx - 1)).toBeLessThan(0.02)
  })
})
