import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import initRecon from '../../wasm/reconstruction/reconstruction.js'
import { RECONSTRUCT_DEFAULTS } from '../defaults.user.js'
import { SFM_TUNING } from '../tuning.js'
import { controlNote, createBundleSession } from './bundleSession.js'
import { createSelfCalFold } from './selfCalFold.js'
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
  // Twelve photos straight down on level ground, their tags saying 1000 px where the sensor
  // table of the camera model gives 1123, and a thirteenth photo not yet registered.
  it('holds every photo of the group, also one that registers later', async () => {
    const K = { fx: 1000, fy: 1000, cx: 500, cy: 375 }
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
    const poses = Array.from({ length: 12 }, (_, i) => {
      const R = down((rnd() - 0.5) * 0.02, (rnd() - 0.5) * 0.02)
      const C = [30 * (i % 4), 30 * Math.floor(i / 4), 100]
      return { R, t: R.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2])) }
    })
    const points = Array.from({ length: 600 }, () => [rnd() * 190 - 50, rnd() * 160 - 50, 0])
    const uuids = [...poses.map((_, i) => `c${i}`), 'later']
    const pixel = (i, X) => {
      const p = poses[i].R.map((r, k) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + poses[i].t[k])
      return { x: (K.fx * p[0]) / p[2] + K.cx + rnd() - 0.5, y: (K.fy * p[1]) / p[2] + K.cy + rnd() - 0.5 }
    }
    const imgs = uuids.map((uuid, i) => {
      const xy = new Float64Array(2 * points.length).fill(NaN)
      if (i < poses.length)
        points.forEach((X, k) => {
          const q = pixel(i, X)
          if (q.x >= 0 && q.x <= 1000 && q.y >= 0 && q.y <= 750) xy.set([q.x, q.y], 2 * k)
        })
      const meta = { width: 1000, height: 750, model: 'FC300S', focalLength: 6.5 }
      return { uuid, name: uuid, sensorId: 's', meta, kp: { n: points.length, xy } }
    })
    const tracks = createTrackStore(imgs.map((im) => im.kp.n))
    points.forEach((X, k) => {
      const seenBy = imgs.flatMap((im, i) => (Number.isFinite(im.kp.xy[2 * k]) ? [i] : []))
      if (seenBy.length < 2) return
      const p = tracks.addPoint(...X)
      for (const i of seenBy) tracks.addView(p, i, k)
    })
    const source = 'EXIF 35mm-equivalent focal'
    const cameras = new Map(poses.map((pose, i) => [uuids[i], { ...pose, K: { ...K, source } }]))
    const Kmap = new Map(uuids.map((u) => [u, { ...K, source }]))
    const sensorIntByUuid = new Map(uuids.map((u) => [u, 0]))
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
      cfg: { ...RECONSTRUCT_DEFAULTS, ...SFM_TUNING, selfCalStaged: true },
      cameras,
      tracks,
      ids: makeImageIds(uuids),
      keypointsAt: (i) => imgs[i].kp,
      imageByUuid: (u) => imgs.find((im) => im.uuid === u),
      sensorIntByUuid,
      intrinsicsRecord: new Map([['s', { sensorId: 's', fxNominal: K.fx, source }]]),
      selfCalRecord: { passes: [], adjustments: [] },
      selfCal,
      cameraPriors: [],
      gcps: [],
      modelReprojStats: () => ({ median: 0, mean: 0, p95: 0, max: 0, count: 0 }),
      log: () => {},
    })
    await bundles.runBundleAdjust('post-filter bundle adjustment 1', 20, 'f', { lensSigma: true })
    const held = (6.5 / 6.17) * 1000
    expect(cameras.get('c0').K.fx).toBeCloseTo(held, 6)
    expect(Kmap.get('later').fx).toBeCloseTo(held, 6)
  })
})
