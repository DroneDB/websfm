import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeCog, writeGeoTiff, geoKeysForEpsg } from '../../../src/core/products/geotiff.js'
import { distortPixel } from '../../../src/core/sfm/distortion.js'
import { denseScore } from './dense.mjs'
import { depthScore, rawPixel } from './depth.mjs'
import { meshDistance } from './mesh-distance.mjs'
import { resultJson } from './lib/cli.mjs'
import { readMesh } from './lib/mesh.mjs'
import { openGeoTiff, plane } from './lib/raster.mjs'
import { gridMesh } from './lib/testScenes.mjs'

const options = { samples: 20_000, thresholds: [0.05, 0.25, 0.5] }
const flat = gridMesh({})

describe('mesh distance', () => {
  // [name, test mesh, testToTruth mean, truthToTest share within 0.05, truth samples cropped %]
  it.each([
    ['truth against truth', flat, 0, 100, 0],
    ['a parallel plane', gridMesh({ z: () => 0.3 }), 0.3, 0, 0],
    // A 4 × 4 hole of a 10 × 10 plane: 16 % of the surface, less the 5 cm at its rim.
    ['a hole in the middle', gridMesh({ hole: (x, y) => Math.abs(x - 5) < 2 && Math.abs(y - 5) < 2 }), 0, 84.8, 0],
    ['a missing half is cropped and reported', gridMesh({ x1: 5, n: 40 }), 0, 100, 50],
  ])('%s', (_, test, mean, completeness, cropped) => {
    const out = meshDistance(flat, test, options)
    expect(out.testToTruth.mean).toBeCloseTo(mean, 5)
    expect(out.testToTruth.p95).toBeCloseTo(mean, 5)
    expect(Math.abs(out.truthToTest.withinPct[0.05] - completeness)).toBeLessThan(1)
    expect(Math.abs(out.truthToTest.outsideCropPct - cropped)).toBeLessThan(1)
  })

  it('counts a missing part as incomplete when nothing is cropped', () => {
    const out = meshDistance(flat, gridMesh({ x1: 5 }), { ...options, crop: 'none' })
    expect(Math.abs(out.truthToTest.withinPct[0.5] - 55)).toBeLessThan(1.5)
    expect(out.testToTruth.withinPct[0.05]).toBe(100)
  })

  it.each([
    ['no common footprint', gridMesh({ x0: 20, x1: 30 }), /no common footprint/],
    ['an empty mesh', { pos: new Float64Array(0), idx: new Uint32Array(0) }, /no area|no common/],
  ])('refuses %s', (_, test, message) => {
    expect(() => meshDistance(flat, test, options)).toThrow(message)
  })
})

// Points every 4 cm over the plane, `z` above it.
function cloudOn(z, hole = () => false) {
  const out = []
  for (let x = 0; x <= 10; x += 0.04) for (let y = 0; y <= 10; y += 0.04) if (!hole(x, y)) out.push(x, y, z)
  return Float64Array.from(out)
}

describe('dense cloud', () => {
  const dense = (cloud) => denseScore(cloud, flat, { thresholds: [0.05, 0.1], samples: 20_000 })
  it.each([
    // [name, cloud, median and NMAD, coverage within 0.1]
    ['truth against truth', cloudOn(0), 0, 100],
    ['2 cm above', cloudOn(0.02), 0.02, 100],
    ['a quarter missing', cloudOn(0, (x, y) => x > 5 && y > 5), 0, 75.8],
  ])('%s', (_, cloud, distance, coverage) => {
    const out = dense(cloud)
    expect(out.median).toBeCloseTo(distance, 5)
    expect(out.nmad).toBeCloseTo(1.4826 * distance, 5)
    expect(Math.abs(out.coveragePct[0.1] - coverage)).toBeLessThan(1)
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
    map: async () => ({ width: 200, height: 150, depth: truthDepth, pixel: rawPixel }),
  }
  // A run in units twice as long, with a map of its own size and pinhole K.
  const cameras = new Map(centres.map((C, i) => [`p${i}`, { C: C.map((v) => v / 2), lens }]))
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
  ])('%s', async (_, maps, within, coverage) => {
    const out = await depthScore({ maps, cameras, truth })
    expect(out.scale).toBeCloseTo(2, 6)
    expect(out.withinPct).toBeCloseTo(within, 0)
    expect(Math.abs(out.coveragePct - coverage)).toBeLessThan(1)
  })

  it.each([
    ['no lens per camera', map(1), new Map([...cameras].map(([n, c]) => [n, { C: c.C }])), /no lens/],
    ['an empty map', map(1, () => false), cameras, /no pixel has a depth/],
    ['no camera in common', map(1), new Map([['x', { C: [0, 0, 0], lens }]]), /only 0 cameras/],
  ])('refuses %s', async (_, maps, run, message) => {
    await expect(depthScore({ maps, cameras: run, truth })).rejects.toThrow(message)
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
