// The true inputs and their measures on a survey whose truth is a formula: a tilted plane
// seen by four cameras through a lens with distortion.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { colmapToSparse, parseColmapModel, readColmapModel } from '../../../src/core/io/colmapModel.js'
import { cameraCenter } from '../../../src/core/sfm/geometry.js'
import { facingUp } from './lib/mesh.mjs'
import { depthAt, photoPixel, pointAt } from './lib/camera.mjs'
import { modelToEnu } from './lib/inputs.mjs'
import { gridMesh } from './lib/testScenes.mjs'
import { pointError } from './depth.mjs'
import { tempDir } from '../campaign/tempDir.testutil.mjs'
import { writeExport } from '../websfm/exports.mjs'
import { addNoise, measureNoise, sampleTrueCloud } from '../truth/cloud.mjs'
import { truePlanes } from '../truth/planes.mjs'
import { cameraPoint, openSurvey, rayTable, worldPoint } from '../truth/survey.mjs'
import { plantedCameras, readTies, recordedPixel, trueTies, writeColmapModel } from '../truth/ties.mjs'
import { table } from '../truth/measures.mjs'
import { runStages } from '../stages.mjs'

const lens = {
  width: 160,
  height: 120,
  fx: 150,
  fy: 150,
  cx: 81,
  cy: 58.5,
  k1: -0.05,
  k2: 0.01,
  k3: 0,
  p1: 0.001,
  p2: 0,
}
// The plane z = 0.1 x − 0.05 y, and cameras that look straight down on it from about 20 m.
const SLOPE = [0.1, -0.05]
const height = (x, y) => SLOPE[0] * x + SLOPE[1] * y
const NORMAL = [-SLOPE[0], -SLOPE[1], 1].map((v) => v / Math.hypot(SLOPE[0], SLOPE[1], 1))
const DOWN = [
  [1, 0, 0],
  [0, -1, 0],
  [0, 0, -1],
]
const CENTRES = { 'a.jpg': [-4, 0, 20], 'b.jpg': [4, 0, 20], 'c.jpg': [0, 4, 21], 'd.jpg': [0, -4, 19] }

// The depth along the axis at which the ray of a pixel meets the plane.
function planeDepth(C, u, v) {
  const [x, y] = pointAt(lens, u, v, 1)
  const d = worldPoint({ R: DOWN, C: [0, 0, 0] }, x, y, 1)
  return (height(C[0], C[1]) - C[2]) / (d[2] - SLOPE[0] * d[0] - SLOPE[1] * d[1])
}

async function survey() {
  const dir = tempDir('truth-')
  mkdirSync(join(dir, 'depth'))
  const cameras = Object.fromEntries(Object.entries(CENTRES).map(([name, C]) => [name, { R: DOWN, C }]))
  writeFileSync(
    join(dir, 'cameras.json'),
    JSON.stringify({ origin: { lat: 45, lon: 9, h: 0 }, crs: 'EPSG:32632', lens, cameras }),
  )
  for (const [name, C] of Object.entries(CENTRES)) {
    const depth = new Float32Array(lens.width * lens.height)
    for (let v = 0; v < lens.height; v++)
      for (let u = 0; u < lens.width; u++) depth[v * lens.width + u] = planeDepth(C, u, v)
    writeFileSync(join(dir, 'depth', name.replace('jpg', 'f32')), depth)
  }
  return openSurvey(dir)
}

// The run's camera of a photo: the true pose, in a model frame that is the truth's own.
const runCamera = (C) => {
  const t = DOWN.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]))
  const { width, height: h, fx, fy, cx, cy, k1, k2, k3, p1, p2 } = lens
  return { R: DOWN, t, C, K: { fx, fy, cx, cy }, dist: { k1, k2, k3, p1, p2 }, width, height: h }
}
const runCameras = () => new Map(Object.entries(CENTRES).map(([n, C]) => [n[0], runCamera(C)]))

// A map of a photo at half its size, as a depth run has one.
const MAP = { width: 80, height: 60, K: { fx: 75, fy: 75, cx: 40, cy: 29 } }

describe('the true planes of a depth map', () => {
  it('hold the depth and the normal of the surface where each ray of the map meets it', async () => {
    const truth = await survey()
    const C = CENTRES['b.jpg']
    const planes = truePlanes(MAP, lens, await truth.depth('b.jpg'), rayTable(lens))
    for (const [u, v] of [
      [10, 10],
      [40, 30],
      [70, 50],
    ]) {
      const i = v * MAP.width + u
      const p = photoPixel(lens, [(u - MAP.K.cx) / MAP.K.fx, (v - MAP.K.cy) / MAP.K.fy, 1])
      expect(planes.depth[i]).toBeCloseTo(planeDepth(C, p[0], p[1]), 3)
      const n = worldPoint({ R: DOWN, C: [0, 0, 0] }, ...planes.normals.subarray(3 * i, 3 * i + 3))
      n.forEach((value, k) => expect(value).toBeCloseTo(NORMAL[k], 3))
    }
  })

  it('takes a value between pixels of one surface only', () => {
    expect(depthAt(Float32Array.from([10, 10.1, 10, 10.1]), 2, 2, 0.5, 0.5)).toBeCloseTo(2 / (1 / 10 + 1 / 10.1), 6)
    const step = Float32Array.from([10, 10.1, 20, 20])
    expect(depthAt(step, 2, 2, 0.6, 0.4)).toBeCloseTo(10.1, 5)
    expect(depthAt(step, 2, 2, 3, 0)).toBe(0)
  })
})

describe('the true sparse model', () => {
  // Three points as a run would hold them: the pinhole pixels of where its cameras saw them.
  async function ties(truth) {
    const points = [
      [0, 0],
      [1, 2],
      [-2, -1],
    ].map(([x, y]) => [x, y, height(x, y)])
    return points.map((X, i) => ({
      xyz: [X[0], X[1], X[2] + 0.3], // the run's point lies off the surface
      views: Object.keys(CENTRES).map((name) => {
        const p = cameraPoint(truth.camera(name), X)
        const off = i === 2 && name === 'a.jpg' ? 20 : 0.5 // a wrong match on one photo
        return { name, x: (lens.fx * p[0]) / p[2] + lens.cx + off, y: (lens.fy * p[1]) / p[2] + lens.cy }
      }),
      at: X,
    }))
  }

  it('puts each point on the surface and drops the observation that is of another feature', async () => {
    const truth = await survey()
    const run = await ties(truth)
    const out = await trueTies(run, runCameras(), truth)
    expect(out.length).toBe(3)
    out.forEach((point, i) => {
      expect(point.xyz[2]).toBeCloseTo(height(point.xyz[0], point.xyz[1]), 3)
      // Under an observation half a pixel off, so within 10 cm of the feature.
      expect(Math.hypot(point.xyz[0] - run[i].at[0], point.xyz[1] - run[i].at[1])).toBeLessThan(0.1)
    })
    expect(out.map((p) => p.views.length)).toEqual([4, 4, 3])
  })

  it('reaches the app as the true cameras, lens and observations', async () => {
    const truth = await survey()
    const points = await trueTies(await ties(truth), runCameras(), truth)
    const dir = tempDir('colmap-')
    const cameras = Object.fromEntries(Object.keys(CENTRES).map((n) => [n, truth.camera(n)]))
    // One camera with a lens of its own.
    cameras['d.jpg'] = { ...cameras['d.jpg'], lens: { ...lens, k1: -0.04 } }
    const written = await writeColmapModel(dir, { cameras, lens, points })
    expect(written.lenses).toBe(2)
    const files = Object.fromEntries(
      ['cameras.txt', 'images.txt', 'points3D.txt'].map((f) => [f, readFileSync(join(dir, f), 'utf8')]),
    )
    const read = readColmapModel(parseColmapModel(files))
    const sparse = colmapToSparse(read, (name) => name)
    expect(sparse.lensByUuid.get('d.jpg').k1).toBeCloseTo(-0.04, 12)
    const lensRead = sparse.lensByUuid.get('a.jpg')
    for (const [k, v] of Object.entries({ k1: lens.k1, k2: lens.k2, k3: lens.k3, p1: lens.p1, p2: lens.p2 }))
      expect(lensRead[k]).toBeCloseTo(v, 12)
    const camera = sparse.cameras.get('a.jpg')
    expect(camera.K.cx).toBeCloseTo(lens.cx, 9)
    cameraCenter(camera).forEach((v, i) => expect(v).toBeCloseTo(CENTRES['a.jpg'][i], 9))
    // An observation, undistorted by the app, is the pinhole projection of its point.
    let seen = 0
    for (let i = 0; i < sparse.points.length; i++)
      sparse.points.forEachPixel(i, (name, x) => {
        const p = cameraPoint(truth.camera(name), sparse.points.xyz(i))
        // The observations were made through the common lens.
        if (name !== 'd.jpg') expect(x).toBeCloseTo((lens.fx * p[0]) / p[2] + lens.cx, 3)
        seen++
      })
    expect(seen).toBe(points.reduce((n, p) => n + p.views.length, 0))
  })

  it('reads back what the run exports of its tie points', async () => {
    const values = Float64Array.from([1, 2, 3, 2, 0, 10, 11, 1, 20, 21])
    vi.stubGlobal('window', {
      bench: {
        tieData: () => ({ names: ['a.jpg', 'b.jpg'], points: 1, b64: Buffer.from(values.buffer).toString('base64') }),
      },
    })
    const prefix = join(tempDir('ties-'), 'run')
    await writeExport({ evaluate: async (f, arg) => f(arg) }, 'exportTies', prefix)
    vi.unstubAllGlobals()
    expect(await readTies(prefix)).toEqual([
      {
        xyz: [1, 2, 3],
        views: [
          { name: 'a.jpg', x: 10, y: 11 },
          { name: 'b.jpg', x: 20, y: 21 },
        ],
      },
    ])
  })
})

describe('a planted camera error', () => {
  // A georeference that turns the model a quarter and doubles it.
  const run = {
    georef: {
      crs: 'EPSG:32632',
      sim: {
        scale: 2,
        R: [
          [0, -1, 0],
          [1, 0, 0],
          [0, 0, 1],
        ],
        t: [500000, 4983000, 0],
      },
    },
  }
  const cameras = { 'a.jpg': runCamera([3, 4, 20]) }

  it('moves every camera 20 cm east on the ground', () => {
    const map = modelToEnu(run, { lat: 45, lon: 9, h: 0 })
    const moved = cameraCenter(plantedCameras(cameras, 'shift', run)['a.jpg'])
    const before = map.point(cameraCenter(cameras['a.jpg'])),
      after = map.point(moved)
    expect(Math.hypot(...after.map((v, i) => v - before[i]))).toBeCloseTo(0.2, 3)
    expect(after[0] - before[0]).toBeCloseTo(0.2, 3)
  })

  it('turns a camera by 0.05 degrees about its own centre', () => {
    const tilted = plantedCameras(cameras, 'tilt', run)['a.jpg']
    cameraCenter(tilted).forEach((v, i) => expect(v).toBeCloseTo(cameraCenter(cameras['a.jpg'])[i], 9))
    const forward = tilted.R[2].reduce((s, v, i) => s + v * cameras['a.jpg'].R[2][i], 0)
    expect((Math.acos(forward) * 180) / Math.PI).toBeCloseTo(0.05, 6)
  })

  it('is seen by the point error of depth maps that are right in their own cameras', async () => {
    const truth = await survey()
    const rays = rayTable(lens)
    const maps = new Map()
    for (const name of Object.keys(CENTRES)) {
      const { depth } = truePlanes(MAP, lens, await truth.depth(name), rays)
      maps.set(name[0], { ...MAP, load: async () => depth })
    }
    const score = (cameras) =>
      pointError({
        maps,
        cameras,
        truth: { cameras: truth.cameras, map: async (n) => ({ ...lens, depth: await truth.depth(`${n}.jpg`) }) },
        place: (p) => p,
      })
    expect((await score(runCameras())).median).toBeLessThan(0.001)
    const shifted = new Map([...runCameras()].map(([n, c]) => [n, runCamera([c.C[0] + 0.2, c.C[1], c.C[2]])]))
    expect((await score(shifted)).median).toBeCloseTo(0.2, 3)
  })

  it('leaves the pixels that saw a point where they were', () => {
    const camera = runCamera([0, 0, 20])
    const moved = plantedCameras({ 'a.jpg': camera }, 'shift', run)['a.jpg']
    expect(recordedPixel(moved, 10, 20)).toEqual(recordedPixel(camera, 10, 20))
  })
})

describe('the sampled cloud', () => {
  it('has a point on the surface in each cell that two cameras see, with its normal', async () => {
    const cloud = await sampleTrueCloud(await survey(), { spacing: 0.5, step: 1, tableBits: 16 })
    // The cameras see about 26 × 20 m together, and the middle of it twice.
    expect(cloud.count).toBeGreaterThan(1000)
    for (let i = 0; i < 3 * cloud.count; i += 3 * 97) {
      expect(cloud.pos[i + 2]).toBeCloseTo(height(cloud.pos[i], cloud.pos[i + 1]), 2)
      for (let k = 0; k < 3; k++) expect(cloud.nrm[i + k]).toBeCloseTo(NORMAL[k], 2)
    }
  })

  it('gets the noise that was measured, place and normal', () => {
    const n = 20_000
    const flat = { count: n, pos: new Float32Array(3 * n), nrm: new Float32Array(3 * n) }
    for (let i = 0; i < n; i++) {
      flat.pos.set([1 + ((i % 100) * 8) / 100, 1 + (Math.floor(i / 100) * 8) / 200, 0], 3 * i)
      flat.nrm.set([0, 0, 1], 3 * i)
    }
    const noisy = addNoise(flat, { sigma: 0.03, angleSigma: 0.1 })
    const measured = measureNoise(noisy, facingUp(gridMesh({})), { truthSamples: 50_000 })
    expect(measured.sigma).toBeCloseTo(0.03, 2)
    expect(measured.angleSigma).toBeCloseTo(0.1, 2)
    expect(Math.abs(measured.bias)).toBeLessThan(0.002)
  })
})

describe('the run of the true inputs', () => {
  it('makes what a stage needs and no more, and every mesh before a textured one is there', () => {
    expect(runStages(['dem'])).not.toContain('depth')
    const all = runStages(['depth', 'cloud', 'dem', 'ortho', 'mesh', 'texture'])
    for (const [first, then] of [
      ['depth', 'truthdepth'],
      ['truthdepth', 'dense'],
      ['truthdem', 'ortho'],
      ['ortho', 'dem:noisy'],
      ['mesh:noisy', 'texture:truth'],
    ])
      expect(all.indexOf(first)).toBeLessThan(all.indexOf(then))
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('the table', () => {
  it("says for each measure what the complete run's value has beyond the true input's", () => {
    const text = table({
      mesh: { true: { 'mesh to truth, median cm': 1 }, chain: { 'mesh to truth, median cm': 3.5 } },
    })
    expect(text).toContain('| 3D model | mesh to truth, median cm | 1 | 3.50 | +2.50 |')
  })
})
