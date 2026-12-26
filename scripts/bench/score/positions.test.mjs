import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { independence, scorePositions } from './positions.mjs'
import { between, crsFrame, enuFrame } from './lib/frames.mjs'
import { nearestRotation } from './lib/geometry.mjs'
import { camerasFile, lensOf, readRun, runGeodetic, runModel } from './lib/inputs.mjs'
import { benchPage, exportedCamera } from './lib/testScenes.mjs'
import { exportsAfter, writeExport } from '../websfm/exports.mjs'
import { positionsInSolve, UNKNOWN_POSITIONS } from '../../../tests/bench/positions.js'

const origin = { lat: 46.2, lon: 9.4, h: 300 }
const crs = 'EPSG:32632'
const enu = enuFrame(origin)
const toCrs = between(enu, crsFrame(crs))
const offset = toCrs([0, 0, 0]).map(Math.round)

const turnZ = (a) => [
  [Math.cos(a), -Math.sin(a), 0],
  [Math.sin(a), Math.cos(a), 0],
  [0, 0, 1],
]
const times = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]))
const lookDown = [
  [1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
]

// A 5 × 5 block of cameras over 160 m, each turned its own way, at slightly different heights.
const CAMERAS = Array.from({ length: 25 }, (_, i) => {
  const x = (i % 5) * 40 - 80,
    y = Math.floor(i / 5) * 40 - 80
  return { name: `p${i}.jpg`, R: times(lookDown, turnZ(i * 0.3)), C: [x, y, 120 + ((i * 7) % 5)] }
})
const truth = camerasFile({ origin, crs, cameras: Object.fromEntries(CAMERAS.map((c) => [c.name, c])) })

const lens = {
  width: 4000,
  height: 3000,
  fx: 2800,
  fy: 2810,
  cx: 1990,
  cy: 1505,
  k1: -0.1,
  k2: 0.02,
  k3: 0,
  p1: 0,
  p2: 0,
}

// What the bench tells of a solve over photos with EXIF positions, held to them or not.
const solved = (posePriors) => {
  const poses = CAMERAS.map((_, i) => ({ source: 'exif', enabled: posePriors, imageId: i, x: 0, y: 0, z: 0 }))
  return positionsInSolve(
    poses,
    poses.map((p) => ({ id: p.imageId })),
    posePriors,
  )
}

/**
 * A run's cameras export that reproduces the truth up to `error`: its model is the CRS less an
 * offset, and its georeference puts the offset back (plus `shift`).
 */
function result({ error = (c) => c, shift = [0, 0, 0], count = CAMERAS.length } = {}) {
  const exported = {}
  for (const camera of CAMERAS.slice(0, count)) {
    const { R, C } = error(camera)
    const at = toCrs(C)
    // The directions of the CRS axes seen in ENU: the grid is turned against north.
    const axes = [0, 1].map((k) => {
      const step = between(crsFrame(crs), enu)(at.map((v, i) => v + (i === k ? 1 : 0))).map((v, i) => v - C[i])
      return step.map((v) => v / Math.hypot(...step))
    })
    const toEnu = nearestRotation([0, 1, 2].map((i) => [axes[0][i], axes[1][i], i === 2 ? 1 : 0]))
    const Rm = times(R, toEnu)
    const m = at.map((v, i) => v - offset[i])
    const t = Rm.map((r) => -(r[0] * m[0] + r[1] * m[1] + r[2] * m[2]))
    exported[camera.name] = exportedCamera({ R: Rm, t }, lens)
  }
  const I = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ]
  const sim = { scale: 1, R: I, t: offset.map((v, i) => v + shift[i]) }
  return { ...solved(false), georef: { crs, method: 'gcps', verticalDatum: 'ellipsoidal', sim }, cameras: exported }
}

const score = (options) => {
  const run = runModel(result(options))
  return scorePositions({ cameras: run.cameras, truth, estimate: runGeodetic(run) })
}

const tilt = (c, a) => ({
  ...c,
  R: times(
    [
      [1, 0, 0],
      [0, Math.cos(a), -Math.sin(a)],
      [0, Math.sin(a), Math.cos(a)],
    ],
    c.R,
  ),
})
const dome = (k) => (c) => ({ ...c, C: [c.C[0], c.C[1], c.C[2] + k * (c.C[0] ** 2 + c.C[1] ** 2)] })

describe('camera positions', () => {
  it.each([
    // [name, options, absolute H, absolute V, fitted V at most, dome at least/at most, max rotation]
    ['truth against truth', {}, 0, 0, 0.002, 0, 0],
    ['a constant shift shows with no fit only', { shift: [0.3, -0.4, 0.5] }, 0.5, 0.5, 0.002, 0, 0],
    ['one camera turned', { error: (c) => (c.name === 'p7.jpg' ? tilt(c, Math.PI / 360) : c) }, 0, 0, 0.002, 0, 0.5],
  ])('%s', (_, options, absoluteH, absoluteV, fittedV, domeM, rotation) => {
    const out = score(options)
    expect(out.cameras.matched).toBe(25)
    expect(out.absolute.rmsH).toBeCloseTo(absoluteH, 3)
    expect(out.absolute.rmsV).toBeCloseTo(absoluteV, 3)
    expect(out.fitted.rmsH).toBeLessThan(0.002)
    expect(out.fitted.rmsV).toBeLessThan(fittedV)
    expect(out.fitted.dome.domeAtEdgeM).toBeCloseTo(domeM, 3)
    expect(out.fitted.rotationDeg.max).toBeCloseTo(rotation, 2)
    expect(out.absolute.rotationDeg.max).toBeCloseTo(rotation, 2)
  })

  it('shows a dome in the fitted error', () => {
    const out = score({ error: dome(2e-5) })
    // 2e-5 r² at the 95 % radius of the block.
    expect(out.fitted.dome.domeAtEdgeM).toBeCloseTo(2e-5 * out.fitted.dome.edgeRadiusM ** 2, 2)
    expect(out.fitted.rmsV).toBeGreaterThan(0.04)
  })

  it('scores geodetic positions (EXIF, RTK) in their own frame', () => {
    const positions = new Map(
      CAMERAS.map((c) => {
        const g = enu.toGeodetic(c.C)
        return [c.name.replace('.jpg', ''), { lat: g.lat, lon: g.lon, alt: g.h }]
      }),
    )
    const run = runModel(result({ shift: [0, 0, 2] }))
    const out = scorePositions({ cameras: run.cameras, truth: { positions }, estimate: runGeodetic(run) })
    expect(out.fitted.rms3d).toBeLessThan(0.002)
    expect(out.absolute.bias[2]).toBeCloseTo(2, 3)
    expect(out.fitted.rotationDeg.available).toBe(false)
  })

  it('leaves out and lists a reference position with no height', () => {
    const positions = new Map(
      CAMERAS.map((c) => {
        const g = enu.toGeodetic(c.C)
        return [c.name.replace('.jpg', ''), { lat: g.lat, lon: g.lon, alt: g.h }]
      }),
    )
    const run = runModel(result())
    positions.get('p3').alt = null
    const out = scorePositions({ cameras: run.cameras, truth: { positions }, estimate: runGeodetic(run) })
    expect(out.cameras.matched).toBe(24)
    expect(out.cameras.incomplete).toEqual(['p3'])
    expect(out.fitted.rms3d).toBeLessThan(0.002)
    expect(out.absolute.rmsV).toBeLessThan(0.002)
  })

  it('says why there is no error without a fit', () => {
    const doc = result()
    doc.georef = null
    const run = runModel(doc)
    const out = scorePositions({ cameras: run.cameras, truth, estimate: runGeodetic(run) })
    expect(out.absolute).toEqual({ available: false, reason: expect.stringMatching(/no georeference/) })
  })

  it.each([
    ['too few cameras', () => score({ count: 2 }), /only 2 of 2 cameras match/],
    ['a run with no model', () => runModel({ stages: { recon: {} } }), /not a cameras export/],
    [
      'a file that says nothing of the positions',
      () => runModel({ georef: null, cameras: {} }),
      /not a cameras export/,
    ],
    [
      'a lens with a part that is not applied',
      () => lensOf({ ...result().cameras['p0.jpg'], refraction: {} }, 'p0'),
      /refraction/,
    ],
    ['a camera field that is not known', () => lensOf({ ...result().cameras['p0.jpg'], wobble: 1 }, 'p0'), /wobble/],
    [
      'a run with a number missing in a pose',
      () => {
        const doc = result()
        doc.cameras['p3.jpg'].t[2] = null
        return runModel(doc)
      },
      /pose of "p3" has a number missing/,
    ],
    [
      'cameras of a file with a number missing in a centre',
      () => {
        const spoiled = CAMERAS.map((c) => [c.name, c.name === 'p3.jpg' ? { ...c, C: [0, 0, null] } : c])
        const file = camerasFile({ origin, crs, cameras: Object.fromEntries(spoiled) })
        return scorePositions({ cameras: file.cameras, truth })
      },
      /pose of "p3" has a number missing/,
    ],
  ])('refuses %s', (_, run, message) => {
    expect(run).toThrow(message)
  })
})

describe('a run on disk', () => {
  // The files and the record of a run whose stages are these, written by the bench's own
  // writer: [stage, held to positions] for a recon, [stage] for a georef after it.
  async function folder(...stages) {
    const dir = await mkdtemp(join(tmpdir(), 'score-run-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const record = {}
    let doc
    for (const [entry, held] of stages) {
      const [stage, tag] = entry.split(':')
      if (stage === 'recon') doc = { ...result(), ...solved(held), georef: null }
      else doc = { ...doc, georef: result().georef }
      const page = benchPage({ cameraData: () => JSON.stringify(doc) })
      record[entry] = {}
      for (const key of exportsAfter({ exportCameras: true }, stage))
        record[entry][key] = await writeExport(page, key, join(dir, tag ? `x.${tag}` : 'x'))
    }
    await writeFile(join(dir, 'x.json'), JSON.stringify({ stages: record }))
    return dir
  }

  it('is read by its result or by its export, placed by the georef stage that followed', async () => {
    const dir = await folder(['recon', false], ['georef'])
    const moved = `${dir}-moved`
    await rename(dir, moved)
    onTestFinished(() => rm(moved, { recursive: true, force: true }))
    for (const name of ['x.json', 'x.cameras.json']) {
      const run = await readRun(join(moved, name))
      expect([run.cameras.size, run.positionsInSolve, run.georef.crs]).toEqual([25, 'none', crs])
      expect(Object.keys(run.result.stages)).toEqual(['recon', 'georef'])
      expect(lensOf(run.cameras.get('p3'), 'p3')).toEqual(lens)
    }
  })

  it('with several cameras files is named, never guessed', async () => {
    const dir = await folder(['recon', true], ['georef:x'])
    const file = join(dir, 'x.json')
    await expect(readRun(file)).rejects.toThrow(/recon, georef:x/)
    expect((await readRun(file, 'recon')).georef).toBe(null)
    expect((await readRun(file, 'georef:x')).georef.crs).toBe(crs)
    const tagged = await readRun(join(dir, 'x.x.cameras.json'))
    expect([tagged.positionsInSolve, Object.keys(tagged.result.stages)]).toEqual(['EXIF', ['recon', 'georef:x']])
    await expect(readRun(file, 'recon:y')).rejects.toThrow(/names no cameras export of recon:y/)
  })
})

describe('positions that took part in the run', () => {
  const run = (told, method = 'gcps') => {
    const doc = result()
    return runModel({ ...doc, ...told, georef: { ...doc.georef, method } })
  }
  it.each([
    // [name, run, against, flag, solve independent, absolute error independent]
    ['a free solve on GCPs', run(solved(false)), 'reference', false, true, true],
    ['a free solve, georeferenced by the positions', run(solved(false), 'poses'), 'reference', false, true, false],
    ['a held solve, allowed', run(solved(true)), 'reference', true, false, false],
    ['a held solve against exact truth', run(solved(true), 'poses'), 'truth', false, true, true],
    ['a run that cannot tell, allowed', run(UNKNOWN_POSITIONS), 'reference', true, null, null],
  ])('%s', (_, model, against, allowHeld, solve, absolute) => {
    const out = independence(model, against, { allowHeld })
    expect([out.solveIndependent, out.absoluteIndependent]).toEqual([solve, absolute])
  })
  it.each([
    ['a held solve', run(solved(true)), /held to positions \(EXIF\)/],
    ['a run that cannot tell', run(UNKNOWN_POSITIONS), /cannot tell/],
  ])('refuses %s against measured positions', (_, model, message) => {
    expect(() => independence(model, 'reference')).toThrow(message)
  })
})
