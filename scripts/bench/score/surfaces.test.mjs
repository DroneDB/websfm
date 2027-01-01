import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { seededRandom } from '../../../src/core/features/retrieval.js'
import { writeCog, writeGeoTiff, geoKeysForEpsg } from '../../../src/core/products/geotiff.js'
import { distortPixel, undistortPixel } from '../../../src/core/sfm/distortion.js'
import { readoutFraction } from '../../../src/core/sfm/geometry.js'
import { compareOutputs } from './compare.mjs'
import { cloudExport, denseScore, readCloud } from './dense.mjs'
import { depthExport, depthScore, rawPixel } from './depth.mjs'
import { meshDistance } from './mesh-distance.mjs'
import { resultJson } from './lib/cli.mjs'
import { readMesh } from './lib/mesh.mjs'
import { openGeoTiff, plane } from './lib/raster.mjs'
import { benchPage, exportedCamera, gridMesh } from './lib/testScenes.mjs'
import { cloudPart } from '../../../tests/bench/cloudPart.js'
import { PROJECT_CLOUD_POINTS, meshPly, writeExport, writeProjectCloud } from '../websfm/exports.mjs'

const options = { samples: 20_000, thresholds: [0.05, 0.25, 0.5] }
const flat = gridMesh({})

describe('mesh distance', () => {
  // [name, test mesh, testToTruth mean, truthToTest share within 0.05, test samples cropped %, crop]
  it.each([
    ['truth against truth', flat, 0, 100, 0],
    ['a parallel plane', gridMesh({ z: () => 0.3 }), 0.3, 0, 0],
    // A 4 × 4 hole of a 10 × 10 plane: 16 % of the surface, less the 5 cm at its rim.
    ['a hole in the middle', gridMesh({ hole: (x, y) => Math.abs(x - 5) < 2 && Math.abs(y - 5) < 2 }), 0, 84.8, 0],
    // Half of the surface, and the 5 cm beside it.
    ['a missing half is incomplete', gridMesh({ x1: 5 }), 0, 50.5, 0],
    ['a missing half, on the common footprint only', gridMesh({ x1: 5 }), 0, 100, 0, 'common'],
    ['a surface twice as wide', gridMesh({ x1: 20 }), 0, 100, 50],
  ])('%s', (_, test, mean, completeness, cropped, crop) => {
    const out = meshDistance(flat, test, { ...options, crop })
    expect(out.testToTruth.mean).toBeCloseTo(mean, 5)
    expect(out.testToTruth.p95).toBeCloseTo(mean, 5)
    expect(Math.abs(out.truthToTest.withinPct[0.05] - completeness)).toBeLessThan(1)
    expect(Math.abs(out.testToTruth.outsideCropPct - cropped)).toBeLessThan(1)
  })

  it.each([
    ['no common footprint', gridMesh({ x0: 20, x1: 30 }), /no common footprint/],
    ['an empty mesh', { pos: new Float64Array(0), idx: new Uint32Array(0) }, /no area|no common/],
  ])('refuses %s', (_, test, message) => {
    expect(() => meshDistance(flat, test, options)).toThrow(message)
  })
})

// Points every 4 cm over the plane, `z` above it (give or take up to `noise`).
function cloudOn(z, hole = () => false, noise = 0) {
  const rand = seededRandom(3)
  const out = []
  for (let x = 0; x <= 10; x += 0.04)
    for (let y = 0; y <= 10; y += 0.04) if (!hole(x, y)) out.push(x, y, z + (2 * rand() - 1) * noise)
  return Float64Array.from(out)
}
const none = () => false

describe('dense cloud', () => {
  const dense = (cloud, surface = flat, exported) =>
    denseScore(cloud, surface, { thresholds: [0.05, 0.1], samples: 20_000, exported })
  const turned = { pos: flat.pos, idx: flat.idx.map((_, i) => flat.idx[i - (i % 3) + [0, 2, 1][i % 3]]) }
  it.each([
    // [name, cloud, surface, bias, NMAD (of even noise ±n: 1.4826 n/2), coverage within 0.1]
    ['truth against truth', cloudOn(0), flat, 0, 0, 100],
    ['2 cm above', cloudOn(0.02), flat, 0.02, 0, 100],
    ['2 cm below', cloudOn(-0.02), flat, -0.02, 0, 100],
    ['2 cm above a surface wound the other way', cloudOn(0.02), turned, 0.02, 0, 100],
    ['2 cm above with 1 cm of noise', cloudOn(0.02, none, 0.01), flat, 0.02, 1.4826 * 0.005, 100],
    ['no bias with 1 cm of noise', cloudOn(0, none, 0.01), flat, 0, 1.4826 * 0.005, 100],
    ['a quarter missing', cloudOn(0, (x, y) => x > 5 && y > 5), flat, 0, 0, 75.8],
  ])('%s', (_, cloud, surface, bias, nmad, coverage) => {
    const out = dense(cloud, surface)
    expect(Math.abs(out.bias - bias)).toBeLessThan(2e-4)
    expect(Math.abs(out.nmad - nmad)).toBeLessThan(2e-4)
    expect(Math.abs(out.unsigned.median - Math.max(Math.abs(bias), nmad / 1.4826))).toBeLessThan(2e-4)
    expect(Math.abs(out.coveragePct[0.1] - coverage)).toBeLessThan(1)
  })
  it('measures the same points whatever order they come in', () => {
    // 63,000 points: of one more, every fourth would be the same ones backwards too.
    const cloud = cloudOn(0.02, none, 0.03).subarray(3)
    const turned = Float64Array.from({ length: cloud.length }, (_, i) => cloud[cloud.length - 3 - i + 2 * (i % 3)])
    const out = dense(cloud)
    expect(out.measured).toBeLessThan(0.5 * out.exportedPoints)
    expect(dense(turned)).toEqual(out)
    // Beside a sharp ridge the nearest faces lie on both sides of a point, and which of them is
    // found first, which gives the sign, hangs on the point asked before.
    const ridges = gridMesh({ n: 20, z: (x) => 1.5 * Math.abs(((x + 1) % 2) - 1) })
    const noisy = cloudOn(0.75, none, 1.2).subarray(3)
    const back = Float64Array.from({ length: noisy.length }, (_, i) => noisy[noisy.length - 3 - i + 2 * (i % 3)])
    expect(dense(back, ridges)).toEqual(dense(noisy, ridges))
  })
  it('refuses the coverage of a part of the points, and tells how many the run has', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'score-cloud-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'x.dense.project.bin'),
      total = PROJECT_CLOUD_POINTS + 5
    // The page's part of a cloud past the limit, on the plane.
    const page = benchPage({
      cloudPointsProject: ({ maxPoints, start, count }) => {
        const part = cloudPart({ totalPoints: total, maxPoints, width: 3, start, count }, (i) => [i % 10, i % 7, 0])
        return { ...part, b64: Buffer.from(part.values.buffer).toString('base64') }
      },
    })
    const stage = await writeProjectCloud(page, 'dense', file, true)
    const read = await readCloud(file, Float64Array, 3, (p) => p)
    const exported = cloudExport({ stages: { 'export:dense': stage } }, file, read.length / 3)
    expect(exported).toEqual({ stride: 2, totalPoints: total })
    const out = dense(read.subarray(0, 3000), flat, exported)
    expect(out.coveragePct.available).toBe(false)
    expect(out.points).toBe(total)
    // Every point: "all", as the runner records it.
    const whole = { ...stage, ...cloudPart({ totalPoints: 9, width: 3, start: 0, count: 9 }, () => [0, 0, 0]) }
    expect(cloudExport({ stages: { e: whole } }, file, 9)).toEqual({ stride: 1, totalPoints: 9 })
    expect(() => cloudExport({ stages: { e: whole } }, file, 8)).toThrow(/another run/)
    // Without the run nothing says that the file is complete.
    expect(dense(cloudOn(0), flat, cloudExport(null, file, 9)).coveragePct.available).toBe(false)
  })
  it.each([
    ['half its faces turned', { pos: flat.pos, idx: flat.idx.map((v, i) => (i % 6 < 3 ? v : turned.idx[i])) }],
    [
      'a piece turned over',
      {
        pos: Float64Array.from([...flat.pos, ...gridMesh({ x0: 20, x1: 30 }).pos]),
        idx: Uint32Array.from([...flat.idx, ...turned.idx.map((v) => v + flat.pos.length / 3)]),
      },
    ],
  ])('refuses a surface with %s', (_, surface) => {
    expect(() => dense(cloudOn(0), surface)).toThrow(/do not all face one side/)
  })
  it('refuses an empty cloud', () => {
    expect(() => dense(new Float64Array(0))).toThrow(/no points/)
  })
})

describe('depth maps', () => {
  const lens = { width: 200, height: 150, fx: 160, fy: 160, cx: 99.5, cy: 74.5, k1: -0.1, k2: 0, k3: 0, p1: 0, p2: 0 }
  // The surface seen at each raw pixel: a plane tilted in the camera's frame.
  const truthDepth = new Float32Array(lens.width * lens.height)
  const depthAt = (xn) => 50 / (1 - 0.3 * xn)
  for (let v = 0; v < 150; v++)
    for (let u = 0; u < 200; u++) {
      // The ray of a raw pixel, by inverting the lens with a few fixed-point steps.
      let x = (u - lens.cx) / lens.fx,
        y = (v - lens.cy) / lens.fy
      for (let i = 0; i < 20; i++) {
        const p = distortPixel(lens.fx * x + lens.cx, lens.fy * y + lens.cy, lens, lens)
        x += (u - p.x) / lens.fx
        y += (v - p.y) / lens.fy
      }
      truthDepth[v * 200 + u] = depthAt(x)
    }
  const centres = [
    [0, 0, 0],
    [10, 0, 0],
    [0, 10, 0],
  ]
  const truth = {
    cameras: new Map(centres.map((C, i) => [`p${i}`, { C }])),
    names: ['p0'],
    map: async () => ({ width: 200, height: 150, depth: truthDepth, pixel: rawPixel }),
  }
  // A run in units twice as long, with a map of its own size and pinhole K.
  const cameras = new Map(centres.map((C, i) => [`p${i}`, { C: C.map((v) => v / 2), ...exportedCamera({}, lens) }]))
  const K = { fx: 80, fy: 80, cx: 49.5, cy: 36.5 }
  const map = (factor, keep = () => true) => {
    const depth = new Float32Array(100 * 74)
    for (let v = 0; v < 74; v++)
      for (let u = 0; u < 100; u++) if (keep(u, v)) depth[v * 100 + u] = (factor * depthAt((u - K.cx) / K.fx)) / 2
    return new Map([['p0', { width: 100, height: 74, K, load: async () => depth }]])
  }

  it.each([
    ['truth against truth', map(1), 100, 100],
    ['2 % too far', map(1.02), 0, 100],
    ['half the pixels', map(1, (u) => u < 50), 100, 50],
    ['an empty map', map(1, () => false), 0, 0],
    ['a photo with no map', map(1), 100, 50, ['p0', 'p1']],
  ])('%s', async (_, maps, within, coverage, names = ['p0']) => {
    const out = await depthScore({ maps, cameras, truth: { ...truth, names } })
    expect(out.missing).toEqual(names.filter((n) => !maps.has(n)))
    expect(out.withinOfTruthPct).toBeCloseTo((within * coverage) / 100, 0)
    expect(out.figures).toEqual(['withinOfTruthPct'])
    expect(out.scale).toBeCloseTo(2, 6)
    expect(out.withinPct).toBeCloseTo(within, 0)
    expect(Math.abs(out.coveragePct - coverage)).toBeLessThan(1)
  })

  it('follows a rolling shutter by the depth of each pixel', async () => {
    // 5 m along x from the first row to the last, 16 pixels, in the units of the truth.
    const rs = { v: [10, 0, 0], h: 150, tau: 0.5 }
    const depth = Float32Array.from({ length: 200 * 150 }, (_, i) => {
      const [u, v] = [i % 200, Math.floor(i / 200)]
      const p = undistortPixel(u, v, lens, lens)
      const moved = rs.tau * readoutFraction(rs, u, v) * rs.v[0]
      return (50 + 0.3 * moved) / (1 - 0.3 * ((p.x - lens.cx) / lens.fx))
    })
    const flat = { ...cameras.get('p0'), R: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] } // prettier-ignore
    const run = (more) => new Map(cameras).set('p0', { ...flat, ...more })
    const rolled = { ...truth, map: async () => ({ width: 200, height: 150, depth, pixel: rawPixel }) }
    const score = (more) => depthScore({ maps: map(1), cameras: run(more), truth: rolled })
    // The run's units are twice as long.
    expect((await score({ rs: { ...rs, v: [5, 0, 0] } })).withinPct).toBeGreaterThan(99.5)
    expect((await score({})).withinPct).toBeLessThan(90)
  })

  it.each([
    ['a camera with no size', map(1), new Map([...cameras].map(([n, c]) => [n, { ...c, width: null }])), /no lens/],
    ['no camera in common', map(1), new Map([['x', cameras.get('p0')]]), /only 0 cameras/],
  ])('refuses %s', async (_, maps, run, message) => {
    await expect(depthScore({ maps, cameras: run, truth })).rejects.toThrow(message)
  })
})

describe('two outputs', () => {
  const output = (score, basis = { scorer: 'x', against: 'truth', seed: 1 }) => ({ basis, ...score })
  const mesh = (test) => output(meshDistance(flat, test, options))
  const cloud = (points, exported) => output(denseScore(points, flat, { samples: 20_000, exported }))
  it.each([
    // [name, A, B, comparable, smaller]
    ['meshes of one extent', mesh(flat), mesh(gridMesh({ z: () => 0.1 })), true, undefined],
    ['a mesh with a hole', mesh(flat), mesh(gridMesh({ hole: (x) => Math.abs(x - 5) < 1 })), false, 'B'],
    ['a cloud with a gap', cloud(cloudOn(0, (x) => x > 8)), cloud(cloudOn(0.02)), false, 'A'],
    ['a cloud in part', cloud(cloudOn(0)), cloud(cloudOn(0), { stride: 2, totalPoints: 9 }), false, 'B'],
  ])('%s', (_, a, b, comparable, smaller) => {
    const out = compareOutputs(a, b)
    expect([out.comparable, out.smaller]).toEqual([comparable, smaller])
    expect(Object.values(out.figures).every((f) => Number.isFinite(f.A) && Number.isFinite(f.B))).toBe(true)
  })
  it('of meshes brought into the frame in other ways are refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'score-mesh-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const bytes = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength)
    const file = join(dir, 'mesh.ply'),
      cameras = join(dir, 'cameras.json')
    await writeFile(file, meshPly(bytes(flat.pos), bytes(flat.idx)))
    await writeFile(cameras, JSON.stringify({ origin: { lat: 0, lon: 9, h: 0 }, cameras: {} }))
    // The command itself, whose arguments are the settings.
    const score = async (name, ...more) => {
      const out = join(dir, `${name}.json`)
      const script = fileURLToPath(new URL('mesh-distance.mjs', import.meta.url))
      const args = [script, '--truth', file, '--test', file, '--crop', 'none', '--samples', '100', '--out', out]
      await promisify(execFile)(process.execPath, [...args, ...more])
      return JSON.parse(await readFile(out, 'utf8'))
    }
    const plain = await score('plain')
    expect(compareOutputs(plain, await score('same')).comparable).toBe(true)
    const moved = await score('moved', '--test-offset', '0,0,0.01')
    expect(() => compareOutputs(plain, moved)).toThrow(/another testOffset$/)
    const [a, b] = await Promise.all(
      ['EPSG:32632', 'EPSG:32633'].map((crs) => score(crs.slice(5), '--test-crs', crs, '--origin', cameras)),
    )
    expect(() => compareOutputs(a, b)).toThrow(/another testCrs$/)
  })
  it('of another truth or other settings are refused', () => {
    const b = output(meshDistance(flat, flat, options), { scorer: 'x', against: 'truth', seed: 2 })
    expect(() => compareOutputs(mesh(flat), b)).toThrow(/another seed/)
    expect(() => compareOutputs(mesh(flat), {})).toThrow(/not an output/)
  })
})

describe('files', () => {
  let dir
  beforeAll(async () => (dir = await mkdtemp(join(tmpdir(), 'score-test-'))))
  afterAll(async () => rm(dir, { recursive: true, force: true }))

  const geo = { pixelScale: [0.5, 0.5, 0], tiepoint: [0, 0, 0, 1000, 2000, 0], geoKeys: geoKeysForEpsg(32632, false) }

  it('reads the app’s DEM (a strip, -9999) and orthophoto (tiles, alpha) window by window', async () => {
    const w = 70,
      h = 50
    const dem = Float32Array.from({ length: w * h }, (_, i) => (i === 71 ? -9999 : i / 8))
    const rgba = Uint8Array.from({ length: 4 * w * h }, (_, i) => (i % 4 === 3 ? (i < 40 ? 0 : 255) : i % 251))
    await writeFile(
      join(dir, 'dem.tif'),
      writeGeoTiff({
        ...geo,
        width: w,
        height: h,
        samples: [{ bits: 32, format: 3 }],
        photometric: 1,
        data: new Uint8Array(dem.buffer),
        gdalNoData: '-9999',
      }),
    )
    await writeFile(
      join(dir, 'ortho.tif'),
      writeCog({
        ...geo,
        width: w,
        height: h,
        tileSize: 16,
        samples: [0, 1, 2, 3].map(() => ({ bits: 8, format: 1 })),
        photometric: 2,
        extraSamples: [2],
        data: rgba,
      }),
    )
    const d = await openGeoTiff(join(dir, 'dem.tif'))
    expect([d.x0, d.y0, d.dx, d.dy, d.crs]).toEqual([1000, 2000, 0.5, 0.5, 'EPSG:32632'])
    const part = await d.read(0, 1, 3, 1)
    expect([...part.valid]).toEqual([1, 0, 1])
    expect(part.data[0][2]).toBe(72 / 8)
    // Outside the raster there is no data.
    expect([...(await d.read(w - 1, 0, 2, 1)).valid]).toEqual([1, 0])

    // A cache smaller than one tile still reads every window.
    const o = await openGeoTiff(join(dir, 'ortho.tif'), { cacheBytes: 1 })
    const whole = await o.read(0, 0, w, h)
    expect(o.channels).toBe(3)
    expect(whole.data[1][w * 33 + 40]).toBe(rgba[4 * (w * 33 + 40) + 1])
    expect(whole.valid.reduce((s, v) => s + v, 0)).toBe(w * h - 10)
    expect(Number.isNaN(plane(whole)[0])).toBe(true)
    await d.close()
    await o.close()
  })

  it('reads the depth maps and the mesh that the bench writes', async () => {
    const plane = Float32Array.from([1.5, 0, 2.5, 3])
    const base64 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64')
    const K = { fx: 2, fy: 2, cx: 0.5, cy: 0.5 }
    const page = benchPage({
      depthMapList: () => JSON.stringify([{ uuid: 'u', name: 'a b.JPG', width: 2, height: 2, K }]),
      depthMapPlane: () => base64(plane),
      meshData: () => ({ crs: 'EPSG:32632', pos: base64(flat.pos), idx: base64(flat.idx) }),
    })
    const { file } = await writeExport(page, 'exportDepthMaps', join(dir, 'x'))
    const map = (await depthExport(join(file, 'index.json'))).get('a b')
    expect([map.width, map.height, map.K]).toEqual([2, 2, K])
    expect(await map.load()).toEqual(plane)
    expect(await readMesh((await writeExport(page, 'exportMesh', join(dir, 'x'))).file)).toEqual(flat)
  })

  it.each([
    [
      'ascii.ply',
      'ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\n' +
        'element face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n1 1 0\n0 1 0\n4 0 1 2 3\n',
    ],
    ['quad.obj', 'v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvt 0 0\nf 1/1 2/1 3/1 4/1\n'],
  ])('reads %s, a polygon as a fan', async (name, text) => {
    await writeFile(join(dir, name), text)
    const mesh = await readMesh(join(dir, name))
    expect(mesh.pos.length).toBe(12)
    expect([...mesh.idx]).toEqual([0, 1, 2, 0, 2, 3])
  })

  it('writes no result that holds a number that is not one', () => {
    expect(() => resultJson({ a: { nmad: NaN } })).toThrow(/nmad/)
  })
})
