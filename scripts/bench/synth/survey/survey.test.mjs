// The renderer against scenes whose answers are known: a textured plane with a box on it,
// about 300 m from the origin, where a flat UTM grid and the ENU frame differ by
// millimetres. The test of the whole survey writes its files, so it needs Python (PIL,
// GDAL) and exiftool and is skipped without them.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import exifr from 'exifr'
import { fromFile } from 'geotiff'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exifPoseFromMetadata } from '../../../../src/core/io/exifPose.js'
import { normalizeExifMetadata } from '../../../../src/core/io/metadata.js'
import { resolveK } from '../../../../src/core/sfm/reconstruction.js'
import { makeCaster, shared } from './bvh.mjs'
import { idealRay, projectPoint, rotationFromAttitude } from './camera.mjs'
import { makeSurveyFrame } from './frame.mjs'
import { fillRays, rasterBand, renderBand, toLinear, toSrgb8 } from './render.mjs'
import { makeScene } from './scene.mjs'
import { finishBand } from './sensor.mjs'
import { copyTiles, layoutPages } from './textures.mjs'
import { rasterGrid, renderSurvey } from './survey.mjs'

const OFFSET = { e: 475246, n: 5633610 }
const CRS = 'EPSG:32634'
const GROUND = 200,
  TOP = 206
// Model coordinates (metres from the offset): a square of ground and a box standing on it.
const PLANE = { x0: 192, y0: 192, size: 40 }
const BOX = { x0: 207, y0: 209, x1: 213, y1: 215 }
const frame = makeSurveyFrame({ crs: CRS, origin: OFFSET })

const texture = (width, colourAt) => {
  const data = new Uint8Array(width * width * 3)
  for (let row = 0; row < width; row++)
    for (let col = 0; col < width; col++) data.set(colourAt(col, row), (row * width + col) * 3)
  return { width, height: width, data }
}

// Quads as two triangles each, corners in the order of the texture's (0,0) (1,0) (1,1) (0,1).
function modelOf(quads, pages) {
  const vertices = [],
    faces = [],
    uvs = [],
    facePage = []
  const uv = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ]
  for (const { corners, page } of quads) {
    const first = vertices.length / 3
    vertices.push(...corners.flat())
    for (const tri of [
      [0, 1, 2],
      [0, 2, 3],
    ]) {
      faces.push(...tri.map((c) => first + c))
      uvs.push(...tri.flatMap((c) => uv[c]))
      facePage.push(page)
    }
  }
  return {
    vertices: Float64Array.from(vertices),
    faces: Int32Array.from(faces),
    uvs: Float64Array.from(uvs),
    facePage: Int32Array.from(facePage),
    pages,
  }
}

const flat = (x0, y0, x1, y1, z) => [
  [x0, y0, z],
  [x1, y0, z],
  [x1, y1, z],
  [x0, y1, z],
]
const wall = (ax, ay, bx, by) => [
  [ax, ay, GROUND],
  [bx, by, GROUND],
  [bx, by, TOP],
  [ax, ay, TOP],
]
const planeQuad = { corners: flat(PLANE.x0, PLANE.y0, PLANE.x0 + PLANE.size, PLANE.y0 + PLANE.size, GROUND), page: 0 }

// Ground in squares of 5 m, each of its own colour; the box in one colour.
const squares = (col, row) => [30 * Math.floor(col / 32) + 20, 30 * Math.floor(row / 32) + 20, 90]
const boxModel = () =>
  modelOf(
    [
      planeQuad,
      { corners: flat(BOX.x0, BOX.y0, BOX.x1, BOX.y1, TOP), page: 1 },
      { corners: wall(BOX.x0, BOX.y0, BOX.x1, BOX.y0), page: 1 },
      { corners: wall(BOX.x1, BOX.y0, BOX.x1, BOX.y1), page: 1 },
      { corners: wall(BOX.x1, BOX.y1, BOX.x0, BOX.y1), page: 1 },
      { corners: wall(BOX.x0, BOX.y1, BOX.x0, BOX.y0), page: 1 },
    ],
    [texture(256, squares), texture(8, () => [220, 60, 40])],
  )

const sceneOf = (model) => {
  const scene = makeScene(model, frame, { offset: OFFSET })
  scene.pages = layoutPages(scene, new Uint8Array(scene.page.length).fill(1), model.pages)
  scene.pages.forEach((page, i) => copyTiles(model.pages[i].data, page))
  return scene
}

const camera = (x, y, height, yaw, tilt, roll) => ({
  R: rotationFromAttitude(yaw, tilt, roll),
  C: frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, height),
})

const LENS = {
  width: 400,
  height: 300,
  fx: 300,
  fy: 300,
  cx: 195.2,
  cy: 152.6,
  k1: -0.12,
  k2: 0.1,
  k3: -0.02,
  p1: 0.001,
  p2: -0.0015,
}

function render(scene, cam, lens) {
  const rays = shared(Float32Array, lens.width * lens.height * 18)
  fillRays(lens, 3, rays, 0, lens.height)
  const colour = new Float32Array(lens.width * lens.height * 3),
    depth = new Float32Array(lens.width * lens.height)
  const missed = renderBand(scene, makeCaster(scene), cam, lens, 3, [0, 0, 0], rays, 0, lens.height, colour, depth)
  return { colour, depth, missed }
}

describe('photo', () => {
  it('puts a known point of the surface at its projected pixel, within 0.01 px', () => {
    // Soft dots on black ground, 0.3 m (3 px) wide.
    const size = 1024,
      texel = PLANE.size / size,
      sigma = 0.3
    const dots = [
      [211, 212],
      [203, 206],
      [218, 216],
      [204, 218],
      [217, 205],
    ]
    const light = (x, y) =>
      dots.reduce((sum, [dx, dy]) => sum + Math.exp(-((x - dx) ** 2 + (y - dy) ** 2) / (2 * sigma ** 2)), 0)
    const page = texture(size, (col, row) => {
      const v = toSrgb8(light(PLANE.x0 + (col + 0.5) * texel, PLANE.y0 + PLANE.size - (row + 0.5) * texel))
      return [v, v, v]
    })
    const scene = sceneOf(modelOf([planeQuad], [page]))
    const cam = camera(210, 211, GROUND + 30, 25, 8, 4)
    const { colour } = render(scene, cam, LENS)

    const { enu } = scene
    const corner = (i) => Array.from(enu.subarray(i * 3, i * 3 + 3))
    for (const [x, y] of dots) {
      // Where the model point (x, y) is in ENU: on the triangle it falls in, as drawn.
      const s = (x - PLANE.x0) / PLANE.size,
        t = (y - PLANE.y0) / PLANE.size
      const [a, b, c, d] = [0, 1, 2, 3].map(corner)
      const at = (ds, dt) => {
        const ss = s + ds / PLANE.size,
          tt = t + dt / PLANE.size
        return [0, 1, 2].map((i) =>
          ss >= tt ? a[i] + ss * (b[i] - a[i]) + tt * (c[i] - b[i]) : a[i] + tt * (d[i] - a[i]) + ss * (c[i] - d[i]),
        )
      }
      // The dot's centre of light in the photo, by the forward model alone: each patch of
      // the ground weighted by its light and by the pixels it covers.
      let sum = 0,
        su = 0,
        sv = 0
      const step = sigma / 8
      for (let dy = -5 * sigma; dy <= 5 * sigma; dy += step)
        for (let dx = -5 * sigma; dx <= 5 * sigma; dx += step) {
          const p = projectPoint(cam, LENS, at(dx, dy)),
            px = projectPoint(cam, LENS, at(dx + step, dy)),
            py = projectPoint(cam, LENS, at(dx, dy + step))
          const area = Math.abs((px.u - p.u) * (py.v - p.v) - (px.v - p.v) * (py.u - p.u))
          const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma ** 2)) * area
          sum += w
          su += w * p.u
          sv += w * p.v
        }
      const expected = [su / sum, sv / sum]

      const centre = projectPoint(cam, LENS, at(0, 0))
      expect(Math.min(centre.u, centre.v, LENS.width - centre.u, LENS.height - centre.v)).toBeGreaterThan(20)
      let total = 0,
        mu = 0,
        mv = 0
      for (let v = Math.round(centre.v) - 18; v <= Math.round(centre.v) + 18; v++)
        for (let u = Math.round(centre.u) - 18; u <= Math.round(centre.u) + 18; u++) {
          const w = colour[(v * LENS.width + u) * 3]
          total += w
          mu += w * u
          mv += w * v
        }
      expect(Math.hypot(mu / total - expected[0], mv / total - expected[1])).toBeLessThan(0.01)
    }
  })

  it('has its top to the north and its right to the east when it looks down heading north', () => {
    const cam = camera(212, 212, GROUND + 30, 0, 0, 0)
    const at = (x, y) => projectPoint(cam, LENS, frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, GROUND))
    expect(at(217, 212).u).toBeGreaterThan(at(212, 212).u + 30)
    expect(at(212, 217).v).toBeLessThan(at(212, 212).v - 30)
  })

  it('gives the depth along the axis of the surface each pixel centre sees', () => {
    const scene = sceneOf(boxModel())
    const cam = camera(204, 207, GROUND + 25, 40, 25, -3)
    const { depth } = render(scene, cam, LENS)
    let box = 0
    for (let v = 3; v < LENS.height; v += 7)
      for (let u = 3; u < LENS.width; u += 7) {
        const d = depth[v * LENS.width + u]
        if (d < 0) continue
        const [x, y] = idealRay(LENS, u, v)
        const X = [0, 1, 2].map((i) => cam.C[i] + d * (cam.R[0][i] * x + cam.R[1][i] * y + cam.R[2][i]))
        const back = projectPoint(cam, LENS, X)
        expect(Math.hypot(back.u - u, back.v - v)).toBeLessThan(1e-3)
        expect(back.depth).toBeCloseTo(d, 9)
        // On one of the planes of the scene: its distance to the nearest triangle's plane.
        const distances = []
        for (let t = 0; t < scene.page.length; t++) {
          const [p, e1, e2] = [0, 3, 6].map((o) => Array.from(scene.tri.subarray(t * 9 + o, t * 9 + o + 3)))
          const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
          const length = Math.hypot(...n)
          distances.push(Math.abs(n.reduce((s, c, i) => s + c * (X[i] - p[i]), 0)) / length)
          if (distances[t] < 1e-4 && scene.page[t] === 1) box++
        }
        expect(Math.min(...distances)).toBeLessThan(1e-4)
      }
    expect(box).toBeGreaterThan(20)
  })
})

describe('rasters', () => {
  const scene = sceneOf(boxModel())
  const cast = (grid) => {
    const heights = new Float32Array(grid.width * grid.height),
      rgb = new Uint8Array(grid.width * grid.height * 3)
    rasterBand(scene, makeCaster(scene), frame, { ...grid, top: 300 }, 0, grid.height, heights, rgb)
    return { heights, rgb }
  }

  it('hold at each cell centre the height and the colour of the first surface from above', () => {
    const grid = rasterGrid({ e0: OFFSET.e + 195, n0: OFFSET.n + 195, e1: OFFSET.e + 229, n1: OFFSET.n + 229 }, 0.25)
    const { heights, rgb } = cast(grid)
    let checked = 0
    for (let row = 0; row < grid.height; row += 3)
      for (let col = 0; col < grid.width; col += 3) {
        const x = grid.e0 + (col + 0.5) * grid.cell - OFFSET.e,
          y = grid.n1 - (row + 0.5) * grid.cell - OFFSET.n
        const onBox = x > BOX.x0 && x < BOX.x1 && y > BOX.y0 && y < BOX.y1
        // Away from the borders between the squares, where the texture blends two colours.
        const edge = (v) => Math.abs((v % 5) - 2.5) > 2.2
        if (edge(x - PLANE.x0) || edge(y - PLANE.y0)) continue
        const at = row * grid.width + col
        expect(heights[at]).toBeCloseTo(onBox ? TOP : GROUND, 3)
        const texel = PLANE.size / 256
        const expected = onBox ? [220, 60, 40] : squares((x - PLANE.x0) / texel, (PLANE.y0 + PLANE.size - y) / texel)
        expect(Array.from(rgb.subarray(at * 3, at * 3 + 3))).toEqual(expected)
        checked++
      }
    expect(checked).toBeGreaterThan(1000)
  })

  it('place an edge of the box, 300 m from the origin, within 1 mm of the mesh', () => {
    const cell = 0.0005
    const grid = rasterGrid(
      { e0: OFFSET.e + BOX.x1 - 0.01, n0: OFFSET.n + 212, e1: OFFSET.e + BOX.x1 + 0.01, n1: OFFSET.n + 212 + cell },
      cell,
    )
    const { heights } = cast(grid)
    const last = heights.subarray(0, grid.width).findLastIndex((h) => h > TOP - 1)
    const edge = frame.utmToEnu(grid.e0 + (last + 1) * cell, grid.n1 - cell / 2, TOP)
    // The edge of the top in the mesh: its two corners at x1.
    const { enu } = scene
    const corner = (x, y) => {
      const want = frame.utmToEnu(OFFSET.e + x, OFFSET.n + y, TOP)
      for (let i = 0; i < enu.length; i += 3)
        if (Math.hypot(enu[i] - want[0], enu[i + 1] - want[1], enu[i + 2] - want[2]) < 1e-9) return [enu[i], enu[i + 1]]
      return null
    }
    const a = corner(BOX.x1, BOX.y0),
      b = corner(BOX.x1, BOX.y1)
    const off =
      Math.abs((b[0] - a[0]) * (edge[1] - a[1]) - (b[1] - a[1]) * (edge[0] - a[0])) /
      Math.hypot(b[0] - a[0], b[1] - a[1])
    expect(off).toBeLessThan(1e-3)
  })
})

describe('sensor', () => {
  const width = 400,
    height = 300,
    signal = 0.2
  const noise = { shot: 2e-3, read: 0.01 }
  const colour = new Float32Array(width * height * 3).fill(signal)
  const file = (seed, rows) => {
    const out = new Uint8Array(width * height * 3)
    for (const [y0, y1] of rows) finishBand(colour, width, height, { sigma: 0.8, noise, seed }, y0, y1, out)
    return out
  }

  it('adds shot and read noise that depend on the seed and the pixel alone', () => {
    const whole = file(7, [[0, height]])
    let sum = 0,
      sum2 = 0
    for (const value of whole) {
      sum += toLinear[value]
      sum2 += toLinear[value] ** 2
    }
    const mean = sum / whole.length
    expect(mean).toBeCloseTo(signal, 3)
    const expected = Math.sqrt(noise.shot * signal + noise.read ** 2)
    expect(Math.sqrt(sum2 / whole.length - mean ** 2) / expected).toBeCloseTo(1, 1)
    const banded = file(7, [
      [128, height],
      [0, 128],
    ])
    expect(Buffer.from(banded).equals(Buffer.from(whole))).toBe(true)
    expect(Buffer.from(file(8, [[0, height]])).equals(Buffer.from(whole))).toBe(false)
  })
})

const tools = (() => {
  try {
    execFileSync('python3', ['-I', '-c', 'from PIL import Image; from osgeo import gdal'], { stdio: 'ignore' })
    execFileSync('exiftool', ['-ver'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!tools)('a whole survey', () => {
  const lens = {
    width: 200,
    height: 150,
    fx: 150,
    fy: 150,
    cx: 97.1,
    cy: 76.3,
    k1: -0.1,
    k2: 0.05,
    k3: 0,
    p1: 0.001,
    p2: -0.001,
  }
  const spec = {
    name: 'box',
    crs: CRS,
    offset: OFFSET,
    lens,
    focalMm: 4,
    supersample: 3,
    sky: [150, 180, 215],
    blurSigma: 0.6,
    noise: { shot: 1e-4, read: 0.002 },
    jpegQuality: 95,
    gpsSigma: 1.5,
    rtkSigma: { h: 0.01, v: 0.02 },
    cell: 0.25,
    flight: {
      centre: { e: OFFSET.e + 212, n: OFFSET.n + 212 },
      lines: 2,
      perLine: 2,
      lineSpacing: 8,
      photoSpacing: 8,
      obliquesPerSide: 1,
      obliqueTilt: 30,
      agl: 20,
      jitter: { horizontal: 0.3, vertical: 0.2, tilt: 1, yaw: 1 },
    },
  }
  let root, one, eight
  const read = (file) => readFileSync(join(root, '8', file))
  const manifest = (dir) => JSON.parse(readFileSync(join(root, dir, 'manifest.json'), 'utf8'))

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'synth-survey-'))
    one = await renderSurvey(spec, boxModel(), join(root, '1'), { workers: 1 })
    eight = await renderSurvey(spec, boxModel(), join(root, '8'), { workers: 8 })
  }, 120_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('writes the same bytes with 1 worker and with 8', () => {
    expect(Object.keys(manifest('8').files).length).toBeGreaterThan(4 * one.cameras.length)
    expect(manifest('8')).toEqual(manifest('1'))
    expect(eight.cameras.length).toBe(8)
  })

  it('writes EXIF from which the app resolves the focal and the position of cameras.json', async () => {
    const truth = JSON.parse(read('truth/cameras.json'))
    for (const [name, { C }] of Object.entries(truth.cameras)) {
      const tags = await exifr.parse(read(`photos/rtk/${name}`), { xmp: true })
      const meta = normalizeExifMetadata(tags, { width: lens.width, height: lens.height })
      expect(meta.focalLength35).toBeNull()
      expect(resolveK(meta).fx).toBeCloseTo(lens.fx, 9)
      const pose = exifPoseFromMetadata(meta)
      expect(pose.rtkFix).toBe('fixed')
      const enu = frame.geodeticToEnu(pose.lat, pose.lon, pose.altitude)
      expect(Math.hypot(enu[0] - C[0], enu[1] - C[1], enu[2] - C[2])).toBeLessThan(1e-3)
    }
  })

  it('gives the gps variant positions with the error of a receiver and no RTK tags', async () => {
    const truth = JSON.parse(read('truth/cameras.json'))
    const errors = []
    for (const [name, { C }] of Object.entries(truth.cameras)) {
      const meta = normalizeExifMetadata(await exifr.parse(read(`photos/gps/${name}`), { xmp: true }))
      expect(meta.gpsRtkFlag).toBeNull()
      const enu = frame.geodeticToEnu(meta.gpsLat, meta.gpsLon, meta.gpsAlt)
      errors.push(...enu.map((v, i) => v - C[i]))
    }
    const rms = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / errors.length)
    expect(rms).toBeGreaterThan(0.7)
    expect(rms).toBeLessThan(2.5)
  })

  it('writes rasters georeferenced on the same ground as the mesh', async () => {
    const image = await (await fromFile(join(root, '8', 'truth/dsm.tif'))).getImage()
    const [west, north] = image.getOrigin()
    const [cell] = image.getResolution()
    expect(image.getGeoKeys().ProjectedCSTypeGeoKey).toBe(32634)
    const [heights] = await image.readRasters()
    const col = Math.floor((OFFSET.e + 210 - west) / cell),
      row = Math.floor((north - (OFFSET.n + 212)) / cell)
    expect(heights[row * image.getWidth() + col]).toBeCloseTo(TOP, 3)
  })
})
